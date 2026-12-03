import { ObjectId } from "mongodb";
import admin from "../admin/firebase.config.js";
import client from "../config/db.js";
import { createAndSendNotification } from "../utils/notificationHelper.js";
import { broadcastDashboardStats } from "../utils/dashboardHelper.js";
import { convertToBDT } from "../utils/currencyHelper.js";
import {
  calculateOrderTotalPoints,
  parseTaskPoints,
  syncOrderTaskPoints,
} from "./pointsController.js";

const orderCollection = client.db("nexoro").collection("Orders");
const orderCounterCollection = client.db("nexoro").collection("Counters");
const serviceCollection = client.db("nexoro").collection("Services");
const countriesCollection = client.db("nexoro").collection("Countries");
const clientCollection = client.db("nexoro").collection("Clients");
const teamCollection = client.db("nexoro").collection("Team");
const userCollection = client.db("nexoro").collection("Users");
const dealCollection = client.db("nexoro").collection("Deals");
const conversationCollection = client.db("nexoro").collection("Conversations");

// Helper: Generate stable unique task id
const generateTaskId = (index = 0) =>
  `task_${Date.now()}_${index}_${Math.random().toString(36).substring(2, 7)}`;

// Helper: Format tasks with per-member assignee metadata & per-task points (backwards-compatible)
const formatOrderTasks = (
  rawTasks,
  assignedMembersList = [],
  options = {},
) => {
  if (!Array.isArray(rawTasks)) return [];

  const { allowCustomPoints = true, existingTasksById = null } = options;

  const membersById = new Map();
  const membersByEmail = new Map();
  const membersByName = new Map();

  for (const m of assignedMembersList) {
    if (!m) continue;
    if (m.memberId) membersById.set(String(m.memberId).trim(), m);
    if (m.memberEmail)
      membersByEmail.set(String(m.memberEmail).toLowerCase().trim(), m);
    if (m.memberName)
      membersByName.set(String(m.memberName).toLowerCase().trim(), m);
  }

  const singleMember =
    assignedMembersList.length === 1 ? assignedMembersList[0] : null;

  return rawTasks
    .filter((t) => t?.task && String(t.task).trim() !== "")
    .map((t, idx) => {
      const rawAssigneeId = t.assignedTo ? String(t.assignedTo).trim() : "";
      const rawAssigneeEmail = t.assignedToEmail
        ? String(t.assignedToEmail).toLowerCase().trim()
        : "";
      const rawAssigneeName = t.assignedToName
        ? String(t.assignedToName).trim()
        : "";

      let matchedMember =
        (rawAssigneeId && membersById.get(rawAssigneeId)) ||
        (rawAssigneeEmail && membersByEmail.get(rawAssigneeEmail)) ||
        (rawAssigneeName &&
          membersByName.get(rawAssigneeName.toLowerCase())) ||
        null;

      if (
        !matchedMember &&
        !rawAssigneeId &&
        !rawAssigneeEmail &&
        !rawAssigneeName &&
        singleMember
      ) {
        matchedMember = singleMember;
      }

      const taskId = t.id ? String(t.id) : generateTaskId(idx);
      const existingTask = existingTasksById?.get(taskId) || null;
      const existingPoints = existingTask
        ? parseTaskPoints(existingTask.points, 5)
        : 5;
      const taskPoints = allowCustomPoints
        ? parseTaskPoints(t.points, existingPoints)
        : existingPoints;

      return {
        id: taskId,
        task: String(t.task).trim(),
        points: taskPoints,
        isCompleted: Boolean(t.isCompleted),
        assignedTo: matchedMember?.memberId || rawAssigneeId || null,
        assignedToName: matchedMember?.memberName || rawAssigneeName || null,
        assignedToEmail: matchedMember?.memberEmail || rawAssigneeEmail || null,
      };
    });
};

// Helper: Check if a task belongs to a specific caller (legacy unassigned tasks return true)
const isTaskOwnedByCaller = (task, caller, callerTeamId = "") => {
  if (!task) return false;
  const tId = task.assignedTo ? String(task.assignedTo).trim() : "";
  const tEmail = task.assignedToEmail
    ? String(task.assignedToEmail).toLowerCase().trim()
    : "";
  const tName = task.assignedToName
    ? String(task.assignedToName).toLowerCase().trim()
    : "";

  // Legacy task with no specific assignee -> any assigned member can toggle
  if (!tId && !tEmail && !tName) return true;

  const callerId = caller?._id ? caller._id.toString() : "";
  const callerEmail = (caller?.email || "").toLowerCase().trim();
  const callerName = (caller?.name || caller?.displayName || "")
    .toLowerCase()
    .trim();

  if (tId && callerId && tId === callerId) return true;
  if (tId && callerTeamId && tId === callerTeamId) return true;
  if (tEmail && callerEmail && tEmail === callerEmail) return true;
  if (tName && callerName && tName === callerName) return true;

  return false;
};

// Helper: Collect unique recipient IDs for all assigned members on an order
const getAssignedRecipientIds = (orderOrUpdate, fallbackOrder = {}) => {
  const members =
    Array.isArray(orderOrUpdate?.assignedMembers) &&
    orderOrUpdate.assignedMembers.length > 0
      ? orderOrUpdate.assignedMembers
      : Array.isArray(fallbackOrder?.assignedMembers)
        ? fallbackOrder.assignedMembers
        : [];
  const ids = new Set();
  for (const m of members) {
    if (m?.memberId) ids.add(String(m.memberId).trim());
  }
  const single = orderOrUpdate?.assignedTo || fallbackOrder?.assignedTo;
  if (ids.size === 0 && single) {
    ids.add(String(single).trim());
  }
  return Array.from(ids);
};

// Helper: Generate unique orderId using counters collection
export const getNextOrderId = async () => {
  const counter = await orderCounterCollection.findOneAndUpdate(
    { _id: "orderCounter" },
    { $inc: { sequenceValue: 1 } },
    { returnDocument: "after", upsert: true },
  );
  const seq = counter?.sequenceValue ?? counter?.value?.sequenceValue ?? 1;
  return `ORD-${seq}`;
};

//create order

export const createOrder = async (req, res) => {
  const {
    clientId,
    slug,
    planId,
    serviceName,
    servicePrice,
    discount,
    payment,
    paymentMethod,
    amount,
    deadline,
  } = req.body;

  try {
    const orderId = await getNextOrderId();

    let price = 0;
    let serviceTitle = slug;
    let discountNum = 0;
    let amountNum = 0;

    if (slug === "custom") {
      // Custom service: direct BDT, no conversion needed
      price = Number(servicePrice) || 0;
      serviceTitle = serviceName || "Custom Service";
      discountNum = Number(discount) || 0;
      amountNum =
        payment === "Success" ? price - discountNum : Number(amount) || 0;
    } else {
      // Predefined plans: USD prices, convert to BDT
      const serviceData = await serviceCollection.findOne({ slug });
      const planData = serviceData?.plans?.find(
        (plan) => plan.id?.toString() === planId?.toString(),
      );
      const planPriceUSD = Number(planData?.price) || 0;
      price = await convertToBDT(planPriceUSD);
      serviceTitle = serviceData?.title || slug;

      discountNum = Number(discount)
        ? await convertToBDT(Number(discount))
        : 0;

      amountNum =
        payment === "Success"
          ? price - discountNum
          : Number(amount)
            ? await convertToBDT(Number(amount))
            : 0;
    }

    // Determine creator info (Admin vs Member name)
    let createdBy = req.body.createdBy || "Admin";
    let createdByRole = req.body.createdByRole || "admin";
    let createdById = req.body.createdById && ObjectId.isValid(req.body.createdById)
      ? new ObjectId(req.body.createdById)
      : null;
    let callerUser = null;

    if (req.user?.email) {
      const caller = await userCollection.findOne({ email: req.user.email });
      if (caller) {
        callerUser = caller;
        createdById = caller._id;
        createdByRole = caller.role || "admin";
        if (caller.role === "member") {
          createdBy =
            caller.name ||
            caller.displayName ||
            caller.email ||
            req.body.createdBy ||
            "Member";
        } else if (caller.role === "admin") {
          createdBy = caller.name || req.body.createdBy || "Admin";
        }
      }
    }

    // Determine initial assignment (self-assign for member, or assignment by admin)
    let initialAssignedTo = null;
    const shouldSelfAssign =
      req.body.assignToSelf === true || req.body.assignToSelf === "true";

    if (callerUser?.role === "member") {
      if (
        shouldSelfAssign ||
        (req.body.assignedTo &&
          String(req.body.assignedTo) === callerUser._id.toString())
      ) {
        initialAssignedTo = callerUser._id.toString();
      }
    } else if (callerUser?.role === "admin") {
      if (shouldSelfAssign) {
        initialAssignedTo = callerUser._id.toString();
      } else if (req.body.assignedTo) {
        initialAssignedTo = req.body.assignedTo.toString();
      }
    }

    const initialStatus = initialAssignedTo ? "Processing" : "Pending";
    const parsedRewardPoints =
      req.body.rewardPoints !== undefined && req.body.rewardPoints !== null
        ? Math.max(0, Number(req.body.rewardPoints))
        : 5;

    const order = await orderCollection.insertOne({
      clientId,
      orderId,
      service: slug,
      serviceName: slug === "custom" ? serviceName : undefined,
      servicePrice: slug === "custom" ? price : undefined,
      planId: slug === "custom" ? null : planId,
      price,
      discount: discountNum,
      status: initialStatus,
      createdBy,
      createdByRole,
      createdById,
      assignedTo: initialAssignedTo,
      rewardPoints: parsedRewardPoints,
      orderNote: (req.body.orderNote || "").trim(),
      tasks: [],
      amount: amountNum,
      payment,
      paymentMethod,
      deadline: deadline ? new Date(deadline) : null,
      createdAt: new Date(),
    });

    // Send admin notification
    await createAndSendNotification({
      type: "new_order",
      title: "New Order Placed",
      message: `Order ${orderId} has been created for ${serviceTitle} by ${createdBy}.`,
      link: "/dashboard/orders",
    });

    // If order was assigned on creation, send project assignment notification
    if (initialAssignedTo) {
      await createAndSendNotification({
        type: "project_assigned",
        title: "New Project Assigned",
        message: `You have been assigned to order #${orderId} (${serviceTitle}).`,
        link: "/dashboard/projects",
        recipientId: initialAssignedTo,
      });
    }

    // Real-time broadcast for dashboard stats
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err)
    );

    res.status(200).send({ success: true, order });
  } catch (error) {
    console.error("Order error:", error);
    return res
      .status(500)
      .send({ success: false, message: "Failed to create order" });
  }
};

export const confirmOrder = async (req, res) => {
  const { uid, slug, planId } = req.query;

  try {
    const orderId = await getNextOrderId();

    const service = await serviceCollection.findOne({
      slug,
    });

    const plan = service?.plans.find((plan) => plan.id.toString() === planId);
    const planPriceUSD = Number(plan?.price) || 0;
    const convertedPrice = await convertToBDT(planPriceUSD);
    const paidAmount = Number(req.paymentData?.TotalAmount) || convertedPrice;
    const finalPrice = convertedPrice || paidAmount;

    const order = await orderCollection.insertOne({
      uid,
      orderId,
      service: slug,
      planId,
      price: finalPrice,
      status: "Pending",
      createdBy: "User",
      assignedTo: null,
      tasks: [],
      payment: req.paymentData?.Status || "Pending",
      paymentMethod: req.paymentData?.FinancialEntity,
      amount: paidAmount,
      epsData: req.paymentData || null,
      createdAt: new Date(),
    });

    // Send admin notification
    await createAndSendNotification({
      type: "new_order",
      title: "New Order Placed",
      message: `Order ${orderId} has been placed by a customer.`,
      link: "/dashboard/orders",
    });

    // Real-time broadcast for dashboard stats
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err)
    );

    res.status(200).send({ success: true, orderId: order.insertedId });
  } catch (error) {
    console.error("Order error:", error);
    return res
      .status(500)
      .send({ success: false, message: "Failed to create order" });
  }
};

//get all orders
export const getAllOrders = async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;
    const { status, search } = req.query;

    const query = {
      isStandaloneProject: { $ne: true },
    };

    // Status filter
    if (status && status.toLowerCase() !== "all") {
      if (status.toLowerCase() === "due") {
        query.payment = { $ne: "Success" };
        query.status = { $ne: "Cancelled" };
        query.$expr = {
          $gt: [
            {
              $subtract: [
                {
                  $subtract: [
                    {
                      $convert: {
                        input: {
                          $ifNull: [
                            "$price",
                            { $ifNull: ["$servicePrice", 0] },
                          ],
                        },
                        to: "double",
                        onError: 0,
                        onNull: 0,
                      },
                    },
                    {
                      $convert: {
                        input: { $ifNull: ["$discount", 0] },
                        to: "double",
                        onError: 0,
                        onNull: 0,
                      },
                    },
                  ],
                },
                {
                  $convert: {
                    input: { $ifNull: ["$amount", 0] },
                    to: "double",
                    onError: 0,
                    onNull: 0,
                  },
                },
              ],
            },
            0,
          ],
        };
      } else {
        query.status = { $regex: new RegExp(`^${status.trim()}$`, "i") };
      }
    }

    // Search filter
    if (search && search.trim()) {
      const escapedSearch = search.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const searchRegex = new RegExp(escapedSearch, "i");

      // Match clients by name, email, company
      const matchingClients = await clientCollection
        .find({
          $or: [
            { name: { $regex: searchRegex } },
            { email: { $regex: searchRegex } },
            { company: { $regex: searchRegex } },
          ],
        })
        .project({ _id: 1 })
        .toArray();
      const matchingClientIds = matchingClients.map((c) => c._id.toString());

      // Match services by title or slug
      const matchingServices = await serviceCollection
        .find({
          $or: [
            { title: { $regex: searchRegex } },
            { slug: { $regex: searchRegex } },
          ],
        })
        .project({ slug: 1 })
        .toArray();
      const matchingServiceSlugs = matchingServices.map((s) => s.slug);

      const orConditions = [
        { orderId: { $regex: searchRegex } },
        { service: { $regex: searchRegex } },
        { serviceName: { $regex: searchRegex } },
        { clientName: { $regex: searchRegex } },
        { createdBy: { $regex: searchRegex } },
        { payment: { $regex: searchRegex } },
        { paymentMethod: { $regex: searchRegex } },
        { "epsData.CustomerName": { $regex: searchRegex } },
        { "epsData.CustomerEmail": { $regex: searchRegex } },
        { "epsData.CustomerPhone": { $regex: searchRegex } },
      ];

      if (matchingClientIds.length > 0) {
        orConditions.push({ clientId: { $in: matchingClientIds } });
      }
      if (matchingServiceSlugs.length > 0) {
        orConditions.push({ service: { $in: matchingServiceSlugs } });
      }
      if (ObjectId.isValid(search.trim())) {
        orConditions.push({ _id: new ObjectId(search.trim()) });
      }

      query.$or = orConditions;
    }

    // Total orders matching query
    const totalOrders = await orderCollection.countDocuments(query);
    const totalAllOrders = await orderCollection.countDocuments({
      isStandaloneProject: { $ne: true },
    });

    // Group counts for status tabs
    const statusGroups = await orderCollection
      .aggregate([
        { $match: { isStandaloneProject: { $ne: true } } },
        {
          $group: {
            _id: { $toLower: { $ifNull: ["$status", "pending"] } },
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    // Count orders with due
    const dueCount = await orderCollection.countDocuments({
      isStandaloneProject: { $ne: true },
      payment: { $ne: "Success" },
      status: { $ne: "Cancelled" },
      $expr: {
        $gt: [
          {
            $subtract: [
              {
                $subtract: [
                  {
                    $convert: {
                      input: {
                        $ifNull: [
                          "$price",
                          { $ifNull: ["$servicePrice", 0] },
                        ],
                      },
                      to: "double",
                      onError: 0,
                      onNull: 0,
                    },
                  },
                  {
                    $convert: {
                      input: { $ifNull: ["$discount", 0] },
                      to: "double",
                      onError: 0,
                      onNull: 0,
                    },
                  },
                ],
              },
              {
                $convert: {
                  input: { $ifNull: ["$amount", 0] },
                  to: "double",
                  onError: 0,
                  onNull: 0,
                },
              },
            ],
          },
          0,
        ],
      },
    });

    const statusCounts = {
      all: totalAllOrders,
      completed: 0,
      processing: 0,
      pending: 0,
      due: dueCount,
      cancelled: 0,
    };

    statusGroups.forEach((g) => {
      const key = g._id;
      if (key in statusCounts) {
        statusCounts[key] = g.count;
      }
    });

    const orders = await orderCollection
      .find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .toArray();

    const enrichedOrders = await Promise.all(
      orders.map(async (order) => {
        // Firebase থেকে user info
        let userRecord = null;
        if (order.uid) {
          userRecord = await admin.auth().getUser(order.uid);
        } else if (order.clientId) {
          const client = await clientCollection.findOne({
            _id: new ObjectId(order.clientId),
          });
          userRecord = { name: client?.name, email: client?.email };
        }
        let userName =
          userRecord?.displayName ||
          userRecord?.name ||
          order.epsData?.CustomerName ||
          order.clientName ||
          "Unknown User";
        let serviceTitle = order.service;
        let planName = null;
        let planPrice = order.price || 0;

        if (order.service === "custom") {
          serviceTitle = order.serviceName || "Custom Service";
          planName = "Custom Plan";
          planPrice = order.servicePrice || order.price || 0;
        } else {
          // Service info
          const service = await serviceCollection.findOne({
            slug: order.service,
          });
          if (service) {
            serviceTitle = service.title;
            const plan = service.plans?.find(
              (p) => p.id?.toString() === order.planId?.toString(),
            );
            planName = plan?.planName || null;
            planPrice = order.price ?? Number(plan?.price) ?? 0;
          }
        }

        //assigned member
        let member = null;
        if (order.assignedTo) {
          if (ObjectId.isValid(order.assignedTo)) {
            const userDoc = await userCollection.findOne({
              _id: new ObjectId(order.assignedTo),
            });
            if (userDoc) {
              member = {
                memberName: userDoc.name || userDoc.displayName || userDoc.email,
                email: userDoc.email,
                role: userDoc.role,
              };
            } else {
              member = await teamCollection.findOne({
                _id: new ObjectId(order.assignedTo),
              });
            }
          }
        }

        const effectivePrice = Number(planPrice) || 0;
        const discountVal = Number(order.discount) || 0;
        const amountVal = Number(order.amount) || 0;
        const dueAmount = effectivePrice - discountVal - amountVal;

        return {
          orderId: order._id.toString(),
          orderUid: order.orderId,
          userName: userName || order.epsData?.customerName || order.clientName,
          serviceTitle,
          planName,
          price: effectivePrice,
          amount: order.amount,
          dueAmount: dueAmount > 0 ? dueAmount : 0,
          assignedTo: order.assignedTo,
          assignedMember:
            order.assignedMembers?.length > 0
              ? order.assignedMembers.map((m) => m.memberName).join(", ")
              : member?.memberName || null,
          assignedMembers: order.assignedMembers || [],
          rewardPoints:
            Array.isArray(order.tasks) && order.tasks.length > 0
              ? calculateOrderTotalPoints(order.tasks)
              : (order.rewardPoints ?? 5),
          tasks: (order.tasks || []).map((t) => ({
            ...t,
            points: parseTaskPoints(t?.points, 5),
          })),
          costs: order.costs || [],
          totalCost:
            order.totalCost ??
            (order.costs?.reduce((a, b) => a + (Number(b.amount) || 0), 0) || 0),
          createdBy: order.createdBy,
          createdByRole: order.createdByRole || null,
          createdById: order.createdById ? order.createdById.toString() : null,
          payment: order.payment,
          paymentMethod: order.paymentMethod,
          status: order.status || "Pending",
          createdAt: order.createdAt,
          deadline: order.deadline || null,
        };
      }),
    );
    res.status(200).json({
      success: true,
      orders: enrichedOrders,
      statusCounts,
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(totalOrders / limit),
        totalOrders,
        limit,
        hasNext: page * limit < totalOrders,
        hasPrev: page > 1,
        start: totalOrders === 0 ? 0 : skip + 1,
        end: Math.min(skip + limit, totalOrders),
      },
    });
  } catch (error) {
    console.error("Get orders error:", error);
    res.status(500).json({ success: false, message: "Failed to fetch orders" });
  }
};

//get order by id
export const getOrder = async (req, res) => {
  const { id } = req.query;

  try {
    if (!id) {
      return res
        .status(400)
        .json({ success: false, message: "Order ID is required" });
    }

    const orderQuery = ObjectId.isValid(id)
      ? { $or: [{ _id: new ObjectId(id) }, { orderId: id }] }
      : { orderId: id };
    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    }

    let user = {};
    if (order.uid) {
      const userRecord = await admin.auth().getUser(order.uid);
      user = { name: userRecord.displayName, email: userRecord.email };
    } else if (order.clientId) {
      const client = await clientCollection.findOne({
        _id: new ObjectId(order.clientId),
      });
      user = { name: client?.name, email: client?.email };
    }

    let service = null;
    let plan = null;

    if (order.service === "custom") {
      service = {
        title: order.serviceName || "Custom Service",
        slug: "custom",
      };
      plan = {
        id: "custom",
        planName: "Custom Plan",
        price: order.servicePrice || order.price || 0,
      };
    } else {
      service = await serviceCollection.findOne({ slug: order.service });
      const rawPlan = service
        ? service.plans?.find(
            (p) => p.id?.toString() === order.planId?.toString(),
          )
        : null;
      plan = rawPlan
        ? {
            ...rawPlan,
            price: order.price ?? rawPlan.price,
            planPriceUSD: rawPlan.price,
          }
        : null;
    }

    let member = {};
    if (order.assignedTo) {
      if (ObjectId.isValid(order.assignedTo)) {
        const userDoc = await userCollection.findOne({
          _id: new ObjectId(order.assignedTo),
        });
        if (userDoc) {
          member = {
            _id: userDoc._id,
            memberName: userDoc.name || userDoc.displayName || userDoc.email,
            email: userDoc.email,
            role: userDoc.role,
          };
        } else {
          const teamMember = await teamCollection.findOne({
            _id: new ObjectId(order.assignedTo),
          });
          if (teamMember) {
            member = teamMember;
          }
        }
      }
    }

    // Fetch deal note if order doesn't have orderNote directly
    let orderNote = order.orderNote || "";
    if (!orderNote && order.dealId) {
      const dealDoc = await dealCollection.findOne({ dealId: order.dealId });
      if (dealDoc?.orderNote) {
        orderNote = dealDoc.orderNote;
      }
    }

    // Fetch conversation internal notes linked to this order or client
    let conversationNotes = [];
    const convQuery = order.roomId
      ? { roomId: order.roomId }
      : order.clientId
      ? { clientId: order.clientId }
      : null;

    if (convQuery) {
      const conv = await conversationCollection.findOne(convQuery, {
        projection: { internalNotes: 1 },
      });
      if (Array.isArray(conv?.internalNotes)) {
        conversationNotes = conv.internalNotes;
      }
    }

    // Merge notes on order if order itself has internalNotes array
    const combinedNotes = [
      ...(Array.isArray(order.internalNotes) ? order.internalNotes : []),
      ...conversationNotes,
    ];

    // Deduplicate notes by _id if any overlaps exist
    const uniqueNotesMap = new Map();
    combinedNotes.forEach((n) => {
      if (n?._id) uniqueNotesMap.set(String(n._id), n);
    });
    const finalNotes = Array.from(uniqueNotesMap.values()).sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt)
    );

    res.status(200).json({
      success: true,
      order: {
        ...order,
        orderNote: orderNote || null,
        internalNotes: finalNotes,
        tasks: (order.tasks || []).map((t) => ({
          ...t,
          points: parseTaskPoints(t?.points, 5),
        })),
        rewardPoints:
          Array.isArray(order.tasks) && order.tasks.length > 0
            ? calculateOrderTotalPoints(order.tasks)
            : (order.rewardPoints ?? 5),
        costs: order.costs || [],
        totalCost:
          order.totalCost ??
          (order.costs?.reduce((a, b) => a + (Number(b.amount) || 0), 0) || 0),
        user,
        service,
        plan,
        assignedMembers: order.assignedMembers || [],
        assignedMember:
          Array.isArray(order.assignedMembers) && order.assignedMembers.length > 0
            ? order.assignedMembers.map((m) => m.memberName).join(", ")
            : member?.memberName || "Not Assigned",
      },
    });
  } catch (error) {
    console.error("Get order error:", error);
    res.status(500).json({ success: false, message: "Failed to fetch order" });
  }
};

//update order
export const updateOrder = async (req, res) => {
  const { orderId } = req.query;
  const {
    uid,
    clientId,
    slug,
    planId,
    serviceName,
    servicePrice,
    discount,
    status,
    amount,
    payment,
    paymentMethod,
    deadline,
  } = req.body;

  try {
    if (!orderId) {
      return res
        .status(400)
        .json({ success: false, message: "Order ID is required" });
    }

    const orderQuery = ObjectId.isValid(orderId)
      ? { $or: [{ _id: new ObjectId(orderId) }, { orderId }] }
      : { orderId };
    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    }

    let price = order.price || 0;
    if (slug === "custom") {
      price = Number(servicePrice) || order.price || 0;
    } else if (slug) {
      const serviceData = await serviceCollection.findOne({ slug });
      const planData = serviceData?.plans?.find(
        (plan) => plan.id?.toString() === planId?.toString(),
      );
      if (planData?.price) {
        price = await convertToBDT(Number(planData.price));
      }
    }

    const discountNum = Number(discount) || 0;
    const amountNum = Number(amount) || 0;

    const updateDoc = {
      ...(uid && { uid }),
      ...(clientId && { clientId }),
      service: slug,
      planId: slug === "custom" ? null : planId,
      serviceName: slug === "custom" ? serviceName : null,
      servicePrice: slug === "custom" ? price : null,
      price,
      discount: discountNum,
      amount: amountNum,
      payment,
      paymentMethod,
      ...(deadline !== undefined && {
        deadline: deadline ? new Date(deadline) : null,
      }),
    };

    const result = await orderCollection.updateOne(
      { _id: order._id },
      {
        $set: updateDoc,
      },
    );
    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    // Trigger notification if payment status changed
    if (payment && payment !== order.payment) {
      if (payment === "Success") {
        await createAndSendNotification({
          type: "payment_completed",
          title: "Payment Completed",
          message: `Payment of BDT ${amountNum || order.amount || 0} received for order ${order.orderId}.`,
          link: "/dashboard/orders",
        });
      } else if (payment === "Pending") {
        await createAndSendNotification({
          type: "payment_due",
          title: "Payment Due",
          message: `Payment status updated to Pending for order ${order.orderId}.`,
          link: "/dashboard/orders",
        });
      }
    }

    // Real-time broadcast for dashboard stats & charts
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err)
    );

    res.status(200).json({ success: true, message: "Order updated" });
  } catch (error) {
    console.error("Update order error:", error);
    res.status(500).json({ success: false, message: "Failed to update order" });
  }
};

//update order status
export const updateOrderStatus = async (req, res) => {
  const orderId = req.params.orderId || req.body.orderId;
  const { status } = req.body;
  try {
    if (!orderId) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid or missing order ID" });
    }

    // Role check: Only admin or member can cancel an order
    let caller = null;
    if (req.user?.email) {
      caller = await userCollection.findOne({
        email: { $regex: new RegExp(`^${req.user.email}$`, "i") },
      });
    }
    const isAdmin = caller?.role === "admin";
    const isMember = caller?.role === "member";

    if (!isAdmin && !isMember) {
      return res.status(403).json({
        success: false,
        message: "Only administrators or members can cancel an order",
      });
    }

    // Manual status update is strictly limited to cancellation
    if (status !== "Cancelled") {
      return res.status(400).json({
        success: false,
        message:
          "Order status is automated based on task assignment and completion. Only order cancellation is permitted manually.",
      });
    }

    const orderQuery = ObjectId.isValid(orderId)
      ? { $or: [{ _id: new ObjectId(orderId) }, { orderId }] }
      : { orderId };
    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    }

    if (order.status === "Cancelled") {
      return res.status(200).json({
        success: true,
        message: "Order is already cancelled",
      });
    }

    await orderCollection.updateOne(
      { _id: order._id },
      { $set: { status: "Cancelled" } },
    );

    // Revert all active task/project completion points when order is cancelled
    await syncOrderTaskPoints({
      order: { ...order, status: "Cancelled" },
      tasks: order.tasks || [],
      isCancelled: true,
    });

    const cancellerName =
      caller?.name ||
      caller?.displayName ||
      caller?.email ||
      (isAdmin ? "Admin" : "Member");

    await createAndSendNotification({
      type: "order_cancelled",
      title: "Order Cancelled",
      message: `Order #${order.orderId || orderId} has been Cancelled by ${cancellerName}.`,
      link: "/dashboard/orders",
      recipientRole: "admin",
    });

    if (order.assignedTo) {
      await createAndSendNotification({
        type: "order_cancelled",
        title: "Project Cancelled",
        message: `Your assigned order #${order.orderId || orderId} has been Cancelled by ${cancellerName}.`,
        link: "/dashboard/projects",
        recipientId: order.assignedTo,
      });
    }

    // Real-time broadcast for dashboard stats
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err)
    );

    res.status(200).json({ success: true, message: "Order cancelled successfully" });
  } catch (error) {
    console.error("Update order status error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to update order status" });
  }
};

//assign order to member(s)
export const assignOrderToMember = async (req, res) => {
  const id = req.query.id || req.body.id || req.body.orderId;
  const { assignedTo, assignedMembers, tasks, rewardPoints, rateType, rateValue } = req.body;

  try {
    if (!id) {
      return res.status(400).json({ success: false, message: "Order ID is required" });
    }

    const orderQuery = ObjectId.isValid(id)
      ? { $or: [{ _id: new ObjectId(id) }, { orderId: id }] }
      : { orderId: id };
    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    if (order.status === "Cancelled") {
      return res.status(400).json({
        success: false,
        message: "Cannot assign tasks to a cancelled order",
      });
    }

    // Role check: Only admin can assign any member; Member can only assign themselves to orders they created
    let isAdminCaller = true;
    if (req.user?.email) {
      const caller = await userCollection.findOne({
        email: { $regex: new RegExp(`^${req.user.email}$`, "i") },
      });

      if (!caller) {
        return res.status(401).json({
          success: false,
          message: "User not found",
        });
      }

      const isAdmin = caller.role === "admin";
      isAdminCaller = isAdmin;
      const isMember = caller.role === "member";

      if (!isAdmin) {
        if (!isMember) {
          return res.status(403).json({
            success: false,
            message: "Only administrators and members can assign orders",
          });
        }

        const callerIdStr = caller._id ? caller._id.toString() : "";
        const callerEmail = (caller.email || "").toLowerCase();
        const callerName = (caller.name || caller.displayName || "").toLowerCase();

        const isCreator =
          (order.createdById && order.createdById.toString() === callerIdStr) ||
          (order.createdBy &&
            (order.createdBy.toLowerCase() === callerName ||
              order.createdBy.toLowerCase() === callerEmail));

        if (!isCreator) {
          return res.status(403).json({
            success: false,
            message: "Members can only assign orders they created",
          });
        }

        const isSelfAssign =
          String(assignedTo) === callerIdStr ||
          String(assignedTo).toLowerCase() === callerEmail ||
          String(assignedTo).toLowerCase() === callerName ||
          (Array.isArray(assignedMembers) &&
            assignedMembers.length === 1 &&
            String(assignedMembers[0].memberId) === callerIdStr);

        if (!isSelfAssign) {
          return res.status(403).json({
            success: false,
            message: "Members can only assign themselves to orders they created",
          });
        }
      }
    }

    const orderPrice = Number(order.price) || Number(order.servicePrice) || 0;

    // Format assigned members with payout rate (percentage or flat)
    let formattedAssignedMembers = [];
    const nestedMemberTasks = [];
    if (Array.isArray(assignedMembers) && assignedMembers.length > 0) {
      for (const m of assignedMembers) {
        const memberIdStr = String(m.memberId || m._id || "").trim();
        if (!memberIdStr) continue;

        let memberName = m.memberName || "";
        let memberEmail = m.memberEmail || "";
        let memberRole = m.role || "member";

        if (ObjectId.isValid(memberIdStr)) {
          const userDoc = await userCollection.findOne({ _id: new ObjectId(memberIdStr) });
          if (userDoc) {
            memberName = userDoc.name || userDoc.displayName || userDoc.email;
            memberEmail = userDoc.email || "";
            memberRole = userDoc.role || "member";
          } else {
            const teamDoc = await teamCollection.findOne({ _id: new ObjectId(memberIdStr) });
            if (teamDoc) {
              memberName = teamDoc.memberName || teamDoc.email;
              memberEmail = teamDoc.email || "";
              memberRole = teamDoc.role || "member";
            }
          }
        }

        const mRateType = m.rateType === "flat" ? "flat" : "percentage";
        const mRateValue = Math.max(0, Number(m.rateValue) || 0);
        const mAmount =
          mRateType === "percentage"
            ? Math.round(orderPrice * (mRateValue / 100))
            : mRateValue;

        const memberEntry = {
          memberId: memberIdStr,
          memberName: memberName || "Member",
          memberEmail: memberEmail || "",
          role: memberRole,
          rateType: mRateType,
          rateValue: mRateValue,
          amount: mAmount,
          assignedAt: m.assignedAt ? new Date(m.assignedAt) : new Date(),
        };
        formattedAssignedMembers.push(memberEntry);

        // Also support tasks nested under each member if provided
        if (Array.isArray(m.tasks)) {
          for (const mt of m.tasks) {
            if (mt?.task && String(mt.task).trim() !== "") {
              nestedMemberTasks.push({
                ...mt,
                assignedTo: memberEntry.memberId,
                assignedToName: memberEntry.memberName,
                assignedToEmail: memberEntry.memberEmail,
              });
            }
          }
        }
      }
    } else if (assignedTo) {
      const memberIdStr = String(assignedTo).trim();
      let memberName = "";
      let memberEmail = "";
      let memberRole = "member";

      if (ObjectId.isValid(memberIdStr)) {
        const userDoc = await userCollection.findOne({ _id: new ObjectId(memberIdStr) });
        if (userDoc) {
          memberName = userDoc.name || userDoc.displayName || userDoc.email;
          memberEmail = userDoc.email || "";
          memberRole = userDoc.role || "member";
        } else {
          const teamDoc = await teamCollection.findOne({ _id: new ObjectId(memberIdStr) });
          if (teamDoc) {
            memberName = teamDoc.memberName || teamDoc.email;
            memberEmail = teamDoc.email || "";
            memberRole = teamDoc.role || "member";
          }
        }
      }

      const mRateType = rateType === "flat" ? "flat" : "percentage";
      const mRateValue = Math.max(0, Number(rateValue) || 0);
      const mAmount =
        mRateType === "percentage"
          ? Math.round(orderPrice * (mRateValue / 100))
          : mRateValue;

      formattedAssignedMembers.push({
        memberId: memberIdStr,
        memberName: memberName || "Member",
        memberEmail: memberEmail || "",
        role: memberRole,
        rateType: mRateType,
        rateValue: mRateValue,
        amount: mAmount,
        assignedAt: new Date(),
      });
    }

    const rawTasksInput =
      Array.isArray(tasks) && tasks.length > 0
        ? tasks
        : nestedMemberTasks.length > 0
          ? nestedMemberTasks
          : Array.isArray(tasks)
            ? tasks
            : undefined;
    const existingTasksById = new Map(
      (Array.isArray(order.tasks) ? order.tasks : [])
        .filter((t) => t?.id)
        .map((t) => [String(t.id), t]),
    );
    const formattedTasks =
      rawTasksInput !== undefined
        ? formatOrderTasks(rawTasksInput, formattedAssignedMembers, {
            allowCustomPoints: isAdminCaller,
            existingTasksById,
          })
        : [];

    const updateDoc = {};
    if (formattedAssignedMembers.length > 0) {
      updateDoc.assignedMembers = formattedAssignedMembers;
      updateDoc.assignedTo = formattedAssignedMembers[0].memberId;
      updateDoc.assignedMember = formattedAssignedMembers
        .map((m) => m.memberName)
        .join(", ");
      updateDoc.assignedMemberEmail = formattedAssignedMembers[0].memberEmail;
    } else if (assignedTo !== undefined) {
      updateDoc.assignedTo = assignedTo;
      if (assignedTo === null || assignedTo === "") {
        updateDoc.assignedMembers = [];
        updateDoc.assignedMember = null;
        updateDoc.assignedMemberEmail = null;
      }
    }

    if (rawTasksInput !== undefined) {
      updateDoc.tasks = formattedTasks;
    }

    const currentTasks =
      rawTasksInput !== undefined
        ? formattedTasks
        : Array.isArray(order.tasks)
          ? order.tasks
          : [];

    // Keep order.rewardPoints synced to auto-calculated sum of per-task points
    if (currentTasks.length > 0) {
      updateDoc.rewardPoints = calculateOrderTotalPoints(currentTasks);
    } else if (isAdminCaller && rewardPoints !== undefined && rewardPoints !== null) {
      updateDoc.rewardPoints = Math.max(0, Number(rewardPoints));
    } else if (order.rewardPoints === undefined) {
      updateDoc.rewardPoints = 5;
    }
    const currentAssignedTo =
      updateDoc.assignedTo !== undefined ? updateDoc.assignedTo : order.assignedTo;
    const currentAssignedMembers =
      updateDoc.assignedMembers !== undefined
        ? updateDoc.assignedMembers
        : Array.isArray(order.assignedMembers)
          ? order.assignedMembers
          : [];

    // Dynamic status determination:
    let dynamicStatus = "Pending";
    if (
      currentTasks.length > 0 &&
      currentTasks.every((t) => t.isCompleted === true)
    ) {
      dynamicStatus = "Completed";
    } else if (
      currentAssignedTo ||
      currentAssignedMembers.length > 0 ||
      currentTasks.length > 0
    ) {
      dynamicStatus = "Processing";
    } else {
      dynamicStatus = "Pending";
    }
    updateDoc.status = dynamicStatus;

    const result = await orderCollection.updateOne(
      { _id: order._id },
      { $set: updateDoc },
    );

    // Send project assignment notifications to all assigned members
    let serviceTitle = order?.service || "Project";
    if (order?.service && order.service !== "custom") {
      const service = await serviceCollection.findOne({ slug: order.service });
      if (service?.title) serviceTitle = service.title;
    } else if (order?.serviceName) {
      serviceTitle = order.serviceName;
    }

    if (formattedAssignedMembers.length > 0) {
      for (const m of formattedAssignedMembers) {
        const rateDesc = m.rateValue
          ? ` (${m.rateType === "percentage" ? `${m.rateValue}%` : `৳${m.rateValue}`} earning)`
          : "";
        const memberTaskCount = currentTasks.filter(
          (t) =>
            (t.assignedTo && String(t.assignedTo) === String(m.memberId)) ||
            (t.assignedToEmail &&
              m.memberEmail &&
              t.assignedToEmail.toLowerCase() === m.memberEmail.toLowerCase()),
        ).length;
        const taskDesc =
          memberTaskCount > 0
            ? ` with ${memberTaskCount} task${memberTaskCount > 1 ? "s" : ""}`
            : "";
        await createAndSendNotification({
          type: "project_assigned",
          title: "New Project Assigned",
          message: `You have been assigned to order #${order?.orderId || id} (${serviceTitle})${taskDesc}${rateDesc}.`,
          link: "/dashboard/projects",
          recipientId: m.memberId,
        });
      }
    } else if (assignedTo) {
      await createAndSendNotification({
        type: "project_assigned",
        title: "New Project Assigned",
        message: `You have been assigned to order #${order?.orderId || id} (${serviceTitle}).`,
        link: "/dashboard/projects",
        recipientId: assignedTo,
      });
    }

    if (dynamicStatus !== order.status && dynamicStatus === "Completed") {
      await createAndSendNotification({
        type: "order_completed",
        title: "Order Completed",
        message: `Order #${order.orderId || id} has been marked as Completed.`,
        link: "/dashboard/orders",
        recipientRole: "admin",
      });
    }

    await syncOrderTaskPoints({
      order: { ...order, ...updateDoc },
      tasks: currentTasks,
      isCancelled: false,
    });

    // Real-time broadcast for dashboard stats
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err),
    );

    res.status(200).json({
      success: true,
      message: "Order assigned to member(s) with tasks",
      status: dynamicStatus,
      assignedMembers: updateDoc.assignedMembers || [],
    });
  } catch (error) {
    console.error("Assign order to member error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to assign order to member" });
  }
};

// Update tasks for an order (add, edit, toggle complete, delete tasks)
export const updateOrderTasks = async (req, res) => {
  const id = req.query.id || req.body.orderId || req.params.orderId;
  const { tasks, toggleTask, assignedTo, assignedMembers, rewardPoints } = req.body;

  if (!id) {
    return res.status(400).json({
      success: false,
      message: "Order ID is required",
    });
  }

  try {
    const orderQuery = ObjectId.isValid(id)
      ? { $or: [{ _id: new ObjectId(id) }, { orderId: id }] }
      : { orderId: id };
    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    let caller = null;
    let callerTeamId = "";
    if (req.user?.email) {
      caller = await userCollection.findOne({
        email: { $regex: new RegExp(`^${req.user.email}$`, "i") },
      });
      if (caller?.email) {
        const teamDoc = await teamCollection.findOne({
          email: { $regex: new RegExp(`^${caller.email}$`, "i") },
        });
        if (teamDoc?._id) callerTeamId = teamDoc._id.toString();
      }
    }

    if (order.status === "Cancelled") {
      return res.status(400).json({
        success: false,
        message: "Cannot update tasks on a cancelled order",
      });
    }

    const isAdmin = caller?.role === "admin";
    const isMember = caller?.role === "member";

    // Helper: Apply a targeted atomic single-task toggle
    const handleAtomicToggle = async (canToggleAny) => {
      const existingTasks = Array.isArray(order.tasks) ? order.tasks : [];
      let targetIdx = -1;
      if (toggleTask.taskId) {
        targetIdx = existingTasks.findIndex(
          (t) => t?.id && String(t.id) === String(toggleTask.taskId),
        );
      }
      if (
        targetIdx === -1 &&
        typeof toggleTask.index === "number" &&
        toggleTask.index >= 0 &&
        toggleTask.index < existingTasks.length
      ) {
        targetIdx = toggleTask.index;
      }

      if (targetIdx === -1) {
        return res.status(404).json({
          success: false,
          message: "Task not found",
        });
      }

      const targetTask = existingTasks[targetIdx];
      if (!canToggleAny && !isTaskOwnedByCaller(targetTask, caller, callerTeamId)) {
        return res.status(403).json({
          success: false,
          message: "You can only update completion status of tasks assigned to you",
        });
      }

      const nextCompleted =
        toggleTask.isCompleted !== undefined
          ? Boolean(toggleTask.isCompleted)
          : !Boolean(targetTask.isCompleted);

      const safeTasks = existingTasks.map((t, i) => ({
        ...t,
        id: t.id ? String(t.id) : generateTaskId(i),
        points: parseTaskPoints(t.points, 5),
        isCompleted: i === targetIdx ? nextCompleted : Boolean(t.isCompleted),
      }));

      const allCompleted =
        safeTasks.length > 0 && safeTasks.every((t) => t.isCompleted === true);
      const newStatus = allCompleted ? "Completed" : "Processing";
      const totalTaskPoints = calculateOrderTotalPoints(safeTasks);

      await orderCollection.updateOne(
        { _id: order._id },
        {
          $set: {
            tasks: safeTasks,
            status: newStatus,
            rewardPoints: totalTaskPoints,
          },
        },
      );

      if (newStatus !== order.status) {
        if (newStatus === "Completed") {
          await createAndSendNotification({
            type: "order_completed",
            title: "Order Completed",
            message: `Order #${order.orderId || id} has been marked as Completed because all tasks are finished.`,
            link: "/dashboard/orders",
            recipientRole: "admin",
          });
          const recipientIds = getAssignedRecipientIds(order);
          for (const recId of recipientIds) {
            await createAndSendNotification({
              type: "order_completed",
              title: "Project Completed",
              message: `Your assigned order #${order.orderId || id} has been marked as Completed.`,
              link: "/dashboard/projects",
              recipientId: recId,
            });
          }
        } else if (newStatus === "Processing" && order.status === "Completed") {
          await createAndSendNotification({
            type: "order_status_updated",
            title: "Order Reopened",
            message: `Order #${order.orderId || id} status changed back to Processing as tasks are incomplete.`,
            link: "/dashboard/orders",
            recipientRole: "admin",
          });
        }
      }

      // Always sync per-task points immediately on every toggle
      await syncOrderTaskPoints({
        order: { ...order, tasks: safeTasks, status: newStatus, rewardPoints: totalTaskPoints },
        tasks: safeTasks,
        isCancelled: false,
      });

      broadcastDashboardStats().catch((err) =>
        console.error("Dashboard stats broadcast error:", err),
      );

      return res.status(200).json({
        success: true,
        message: "Task completion updated successfully",
        tasks: safeTasks,
        status: newStatus,
      });
    };

    // If caller is authenticated as member (non-admin)
    if (caller && !isAdmin) {
      if (!isMember) {
        return res.status(403).json({
          success: false,
          message: "Unauthorized to update tasks",
        });
      }

      // Verify this project is assigned to caller
      const callerIdStr = caller._id ? caller._id.toString() : "";
      const isAssignedToCaller =
        (order.assignedTo &&
          (order.assignedTo.toString() === callerIdStr ||
            (callerTeamId && order.assignedTo.toString() === callerTeamId) ||
            order.assignedTo.toString() === caller.email ||
            order.assignedTo.toString().toLowerCase() ===
              (caller.name || "").toLowerCase())) ||
        (order.assignedMemberEmail &&
          order.assignedMemberEmail.toLowerCase() ===
            caller.email.toLowerCase()) ||
        (Array.isArray(order.assignedMembers) &&
          order.assignedMembers.some(
            (m) =>
              (m.memberId && String(m.memberId) === callerIdStr) ||
              (callerTeamId && m.memberId && String(m.memberId) === callerTeamId) ||
              (m.memberEmail &&
                m.memberEmail.toLowerCase() === (caller.email || "").toLowerCase()) ||
              (m.memberName &&
                (caller.name || "").toLowerCase() === (m.memberName || "").toLowerCase()),
          ));

      if (!isAssignedToCaller) {
        return res.status(403).json({
          success: false,
          message: "You can only update tasks for projects assigned to you",
        });
      }

      // Member cannot reassign
      if (
        (assignedTo !== undefined &&
          String(assignedTo) !== String(order.assignedTo)) ||
        assignedMembers !== undefined
      ) {
        return res.status(403).json({
          success: false,
          message: "Only administrators can reassign projects",
        });
      }

      // Handle targeted atomic single-task toggle for member
      if (toggleTask && typeof toggleTask === "object") {
        return handleAtomicToggle(false);
      }

      const callerEmail = (caller.email || "").toLowerCase();
      const callerName = (caller.name || caller.displayName || "").toLowerCase();
      const isCreator =
        (order.createdById && order.createdById.toString() === callerIdStr) ||
        (order.createdBy &&
          (order.createdBy.toLowerCase() === callerName ||
            order.createdBy.toLowerCase() === callerEmail));

      // Non-creator members can ONLY update isCompleted of tasks assigned to them
      if (tasks !== undefined) {
        const existingTasks = Array.isArray(order.tasks) ? order.tasks : [];
        if (!isCreator && tasks.length !== existingTasks.length) {
          return res.status(403).json({
            success: false,
            message:
              "Only administrators or order creators can add or delete tasks. Assigned members can only update completion status.",
          });
        }

        const existingTasksById = new Map(
          existingTasks.filter((t) => t?.id).map((t) => [String(t.id), t]),
        );

        let safeTasks;
        if (isCreator) {
          // Creator member can manage their own tasks; preserve other members' tasks & admin-set points intact
          const otherMembersTasks = existingTasks
            .filter((t) => !isTaskOwnedByCaller(t, caller, callerTeamId))
            .map((t, idx) => ({
              ...t,
              id: t.id ? String(t.id) : generateTaskId(idx),
              points: parseTaskPoints(t.points, 5),
            }));
          const creatorSubmittedOwnTasks = (Array.isArray(tasks) ? tasks : [])
            .filter((t) => {
              if (!t?.task || String(t.task).trim() === "") return false;
              // If the task belongs to another member, skip it (we keep the DB version)
              if (
                (t.assignedTo || t.assignedToEmail || t.assignedToName) &&
                !isTaskOwnedByCaller(t, caller, callerTeamId)
              ) {
                return false;
              }
              return true;
            })
            .map((t, idx) => {
              const taskId = t.id ? String(t.id) : generateTaskId(idx);
              const existingMatch = existingTasksById.get(taskId);
              // Members cannot customize points: preserve existing task's points, default 5 for new tasks
              const lockedPoints = existingMatch
                ? parseTaskPoints(existingMatch.points, 5)
                : 5;
              return {
                id: taskId,
                task: String(t.task).trim(),
                points: lockedPoints,
                isCompleted: Boolean(t.isCompleted),
                assignedTo: callerIdStr,
                assignedToName:
                  caller.name || caller.displayName || caller.email || "Member",
                assignedToEmail: callerEmail,
              };
            });
          safeTasks = [...otherMembersTasks, ...creatorSubmittedOwnTasks];
        } else {
          // Non-creator member: only update isCompleted on their own tasks (never overwrite other members' tasks)
          const submittedById = new Map();
          (Array.isArray(tasks) ? tasks : []).forEach((t) => {
            if (t?.id) submittedById.set(String(t.id), t);
          });

          safeTasks = existingTasks.map((orig, i) => {
            const normalizedOrig = {
              ...orig,
              id: orig.id ? String(orig.id) : generateTaskId(i),
              points: parseTaskPoints(orig.points, 5),
            };
            if (!isTaskOwnedByCaller(orig, caller, callerTeamId)) {
              return normalizedOrig;
            }
            const incoming =
              (orig.id && submittedById.get(String(orig.id))) || tasks[i];
            return {
              ...normalizedOrig,
              isCompleted:
                incoming !== undefined
                  ? Boolean(incoming.isCompleted)
                  : Boolean(orig.isCompleted),
            };
          });
        }

        const allCompleted =
          safeTasks.length > 0 && safeTasks.every((t) => t.isCompleted === true);
        const newStatus = allCompleted ? "Completed" : "Processing";
        const totalTaskPoints = calculateOrderTotalPoints(safeTasks);

        await orderCollection.updateOne(
          { _id: order._id },
          {
            $set: {
              tasks: safeTasks,
              status: newStatus,
              rewardPoints: totalTaskPoints,
            },
          },
        );

        if (newStatus !== order.status) {
          if (newStatus === "Completed") {
            await createAndSendNotification({
              type: "order_completed",
              title: "Order Completed",
              message: `Order #${order.orderId || id} has been marked as Completed because all tasks are finished.`,
              link: "/dashboard/orders",
              recipientRole: "admin",
            });
            const recipientIds = getAssignedRecipientIds(order);
            for (const recId of recipientIds) {
              await createAndSendNotification({
                type: "order_completed",
                title: "Project Completed",
                message: `Your assigned order #${order.orderId || id} has been marked as Completed.`,
                link: "/dashboard/projects",
                recipientId: recId,
              });
            }
          } else if (newStatus === "Processing" && order.status === "Completed") {
            await createAndSendNotification({
              type: "order_status_updated",
              title: "Order Reopened",
              message: `Order #${order.orderId || id} status changed back to Processing as tasks are incomplete.`,
              link: "/dashboard/orders",
              recipientRole: "admin",
            });
          }
        }

        await syncOrderTaskPoints({
          order: { ...order, tasks: safeTasks, status: newStatus, rewardPoints: totalTaskPoints },
          tasks: safeTasks,
          isCancelled: false,
        });

        broadcastDashboardStats().catch((err) =>
          console.error("Dashboard stats broadcast error:", err)
        );

        return res.status(200).json({
          success: true,
          message: "Task completion updated successfully",
          tasks: safeTasks,
          status: newStatus,
        });
      }
    }

    // Admin atomic single-task toggle
    if (toggleTask && typeof toggleTask === "object") {
      return handleAtomicToggle(true);
    }

    // Admin or unrestricted update
    const updateDoc = {};

    const orderPrice = Number(order.price) || Number(order.servicePrice) || 0;
    const nestedMemberTasks = [];

    if (Array.isArray(assignedMembers)) {
      const formattedMembers = [];
      for (const m of assignedMembers) {
        const memberIdStr = String(m.memberId || m._id || "").trim();
        if (!memberIdStr) continue;

        let memberName = m.memberName || "";
        let memberEmail = m.memberEmail || "";
        let memberRole = m.role || "member";

        if (ObjectId.isValid(memberIdStr)) {
          const userDoc = await userCollection.findOne({ _id: new ObjectId(memberIdStr) });
          if (userDoc) {
            memberName = userDoc.name || userDoc.displayName || userDoc.email;
            memberEmail = userDoc.email || "";
            memberRole = userDoc.role || "member";
          } else {
            const teamDoc = await teamCollection.findOne({ _id: new ObjectId(memberIdStr) });
            if (teamDoc) {
              memberName = teamDoc.memberName || teamDoc.email;
              memberEmail = teamDoc.email || "";
              memberRole = teamDoc.role || "member";
            }
          }
        }

        const mRateType = m.rateType === "flat" ? "flat" : "percentage";
        const mRateValue = Math.max(0, Number(m.rateValue) || 0);
        const mAmount =
          mRateType === "percentage"
            ? Math.round(orderPrice * (mRateValue / 100))
            : mRateValue;

        const memberEntry = {
          memberId: memberIdStr,
          memberName: memberName || "Member",
          memberEmail: memberEmail || "",
          role: memberRole,
          rateType: mRateType,
          rateValue: mRateValue,
          amount: mAmount,
          assignedAt: m.assignedAt ? new Date(m.assignedAt) : new Date(),
        };
        formattedMembers.push(memberEntry);

        if (Array.isArray(m.tasks)) {
          for (const mt of m.tasks) {
            if (mt?.task && String(mt.task).trim() !== "") {
              nestedMemberTasks.push({
                ...mt,
                assignedTo: memberEntry.memberId,
                assignedToName: memberEntry.memberName,
                assignedToEmail: memberEntry.memberEmail,
              });
            }
          }
        }
      }

      updateDoc.assignedMembers = formattedMembers;
      if (formattedMembers.length > 0) {
        updateDoc.assignedTo = formattedMembers[0].memberId;
        updateDoc.assignedMember = formattedMembers
          .map((m) => m.memberName)
          .join(", ");
        updateDoc.assignedMemberEmail = formattedMembers[0].memberEmail;
      } else {
        updateDoc.assignedTo = null;
        updateDoc.assignedMember = null;
        updateDoc.assignedMemberEmail = null;
      }
    } else if (assignedTo !== undefined) {
      updateDoc.assignedTo = assignedTo;
      if (assignedTo === null || assignedTo === "") {
        updateDoc.assignedMembers = [];
        updateDoc.assignedMember = null;
        updateDoc.assignedMemberEmail = null;
      }
    }

    const effectiveAssignedMembers =
      updateDoc.assignedMembers !== undefined
        ? updateDoc.assignedMembers
        : Array.isArray(order.assignedMembers)
          ? order.assignedMembers
          : [];

    const rawAdminTasks =
      Array.isArray(tasks)
        ? tasks
        : nestedMemberTasks.length > 0
          ? nestedMemberTasks
          : undefined;

    const existingTasksById = new Map(
      (Array.isArray(order.tasks) ? order.tasks : [])
        .filter((t) => t?.id)
        .map((t) => [String(t.id), t]),
    );

    if (rawAdminTasks !== undefined) {
      updateDoc.tasks = formatOrderTasks(rawAdminTasks, effectiveAssignedMembers, {
        allowCustomPoints: true,
        existingTasksById,
      });
    }

    const currentTasks =
      updateDoc.tasks !== undefined
        ? updateDoc.tasks
        : Array.isArray(order.tasks)
          ? order.tasks
          : [];

    if (currentTasks.length > 0) {
      updateDoc.rewardPoints = calculateOrderTotalPoints(currentTasks);
    } else if (isAdmin && rewardPoints !== undefined && rewardPoints !== null) {
      updateDoc.rewardPoints = Math.max(0, Number(rewardPoints));
    }
    const currentAssignedTo =
      updateDoc.assignedTo !== undefined ? updateDoc.assignedTo : order.assignedTo;
    const currentAssignedMembers = effectiveAssignedMembers;

    // Dynamic status determination:
    let dynamicStatus = "Pending";
    if (
      currentTasks.length > 0 &&
      currentTasks.every((t) => t.isCompleted === true)
    ) {
      dynamicStatus = "Completed";
    } else if (
      currentAssignedTo ||
      currentAssignedMembers.length > 0 ||
      currentTasks.length > 0
    ) {
      dynamicStatus = "Processing";
    } else {
      dynamicStatus = "Pending";
    }
    updateDoc.status = dynamicStatus;

    const result = await orderCollection.updateOne(
      { _id: order._id },
      { $set: updateDoc },
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    // Trigger notification if status changed to Completed
    if (dynamicStatus !== order.status && dynamicStatus === "Completed") {
      await createAndSendNotification({
        type: "order_completed",
        title: "Order Completed",
        message: `Order #${order.orderId || id} has been marked as Completed.`,
        link: "/dashboard/orders",
        recipientRole: "admin",
      });
      const recipientIds = getAssignedRecipientIds(updateDoc, order);
      for (const recId of recipientIds) {
        await createAndSendNotification({
          type: "order_completed",
          title: "Project Completed",
          message: `Your assigned order #${order.orderId || id} has been marked as Completed.`,
          link: "/dashboard/projects",
          recipientId: recId,
        });
      }
    }

    // Always sync per-task points on admin updates (handles completion, edits, point changes, reassignment, deletion)
    await syncOrderTaskPoints({
      order: { ...order, ...updateDoc },
      tasks: currentTasks,
      isCancelled: false,
    });

    // Notify assigned members if newly assigned or tasks were updated
    if (isAdmin) {
      const prevMemberIds = new Set(getAssignedRecipientIds(order));
      const newMemberIds = getAssignedRecipientIds(updateDoc, order);

      let serviceTitle = order?.service || "Project";
      if (order?.service && order.service !== "custom") {
        const service = await serviceCollection.findOne({ slug: order.service });
        if (service?.title) serviceTitle = service.title;
      } else if (order?.serviceName) {
        serviceTitle = order.serviceName;
      }

      for (const recId of newMemberIds) {
        if (!prevMemberIds.has(recId)) {
          await createAndSendNotification({
            type: "project_assigned",
            title: "New Project Assigned",
            message: `You have been assigned to order #${order.orderId || id} (${serviceTitle}).`,
            link: "/dashboard/projects",
            recipientId: recId,
          });
        } else if (rawAdminTasks !== undefined) {
          await createAndSendNotification({
            type: "order_tasks_updated",
            title: "Tasks Updated",
            message: `Tasks have been updated for your assigned order #${order.orderId || id}.`,
            link: "/dashboard/projects",
            recipientId: recId,
          });
        }
      }
    }

    // Real-time broadcast for dashboard stats
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err)
    );

    res.status(200).json({
      success: true,
      message: "Tasks updated successfully",
      tasks: updateDoc.tasks,
      assignedMembers: updateDoc.assignedMembers,
      status: dynamicStatus,
    });
  } catch (error) {
    console.error("Update order tasks error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update order tasks",
    });
  }
};

// Update order/project costs
export const updateOrderCosts = async (req, res) => {
  const { costs } = req.body;
  const id = req.query.id || req.body.orderId;

  try {
    if (!id) {
      return res.status(400).json({
        success: false,
        message: "Invalid or missing order ID",
      });
    }

    const orderQuery = ObjectId.isValid(id)
      ? { $or: [{ _id: new ObjectId(id) }, { orderId: id }] }
      : { orderId: id };
    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Order not found",
      });
    }

    let caller = null;
    if (req.user?.email) {
      caller = await userCollection.findOne({
        email: { $regex: new RegExp(`^${req.user.email}$`, "i") },
      });
    }

    const isAdmin = caller?.role === "admin";
    const isMember = caller?.role === "member";

    if (!isAdmin) {
      if (!isMember) {
        return res.status(403).json({
          success: false,
          message: "Unauthorized to update project costs",
        });
      }

      // Check if project is assigned to caller
      const callerIdStr = caller?._id ? caller._id.toString() : "";
      const isAssignedToCaller =
        (order.assignedTo &&
          (order.assignedTo.toString() === callerIdStr ||
            order.assignedTo.toString() === caller.email ||
            order.assignedTo.toString().toLowerCase() ===
              (caller.name || "").toLowerCase())) ||
        (order.assignedMemberEmail &&
          order.assignedMemberEmail.toLowerCase() ===
            (caller?.email || "").toLowerCase());

      if (!isAssignedToCaller) {
        return res.status(403).json({
          success: false,
          message: "You can only view and update costs for projects assigned to you",
        });
      }
    }

    // Format costs array
    const formattedCosts = Array.isArray(costs)
      ? costs
          .filter((c) => c && c.title && String(c.title).trim() !== "")
          .map((c) => ({
            id:
              c.id ||
              `cost_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            title: String(c.title).trim(),
            amount: Math.max(0, Number(c.amount) || 0),
            note: c.note ? String(c.note).trim() : "",
            date: c.date ? new Date(c.date) : new Date(),
            addedBy:
              c.addedBy ||
              caller?.name ||
              caller?.displayName ||
              caller?.email ||
              (isAdmin ? "Admin" : "Team Member"),
          }))
      : [];

    const totalCost = formattedCosts.reduce(
      (acc, curr) => acc + curr.amount,
      0,
    );

    await orderCollection.updateOne(
      { _id: order._id },
      {
        $set: {
          costs: formattedCosts,
          totalCost: totalCost,
          updatedAt: new Date(),
        },
      },
    );

    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err),
    );

    res.status(200).json({
      success: true,
      message: "Costs updated successfully",
      costs: formattedCosts,
      totalCost,
    });
  } catch (error) {
    console.error("Update order costs error:", error);
    res.status(500).json({
      success: false,
      message: "Failed to update order costs",
    });
  }
};

//delete order
export const deleteOrder = async (req, res) => {
  const { orderId } = req.params;

  try {
    // Defense-in-depth: Only admins can delete orders
    if (req.user?.email) {
      const caller = await userCollection.findOne({
        email: { $regex: new RegExp(`^${req.user.email}$`, "i") },
      });
      if (caller?.role !== "admin") {
        return res
          .status(403)
          .json({ success: false, message: "Only administrators can delete orders" });
      }
    }

    const orderQuery = ObjectId.isValid(orderId)
      ? { $or: [{ _id: new ObjectId(orderId) }, { orderId }] }
      : { orderId };
    const existingOrder = await orderCollection.findOne(orderQuery);
    if (!existingOrder) {
      return res
        .status(404)
        .json({ success: false, message: "Order not found" });
    }

    // Revert any active points awarded for this order's tasks before deleting
    await syncOrderTaskPoints({
      order: existingOrder,
      tasks: existingOrder.tasks || [],
      isCancelled: true,
    });

    await orderCollection.deleteOne({ _id: existingOrder._id });

    // Real-time broadcast for dashboard stats
    broadcastDashboardStats().catch((err) =>
      console.error("Dashboard stats broadcast error:", err)
    );

    res.status(200).json({ success: true, message: "Order deleted" });
  } catch (error) {
    console.error("Delete order error:", error);
    res.status(500).json({ success: false, message: "Failed to delete order" });
  }
};

export const getAllCountries = async (req, res) => {
  try {
    const countries = await countriesCollection.find({}).toArray();

    const formattedCountries = countries.map((country) => {
      return {
        value: country.countryCode,
        label: country.name,
      };
    });

    res.status(200).json({ success: true, countries: formattedCountries });
  } catch (error) {
    console.error("Get countries error:", error);
    res
      .status(500)
      .json({ success: false, message: "Failed to fetch countries" });
  }
};

// Get orders belonging specifically to the logged-in customer
export const getMyOrders = async (req, res) => {
  try {
    const userEmail = req.user?.email?.toLowerCase();
    const uid = req.user?.uid;

    if (!userEmail && !uid) {
      return res.status(401).json({ success: false, message: "User credentials missing" });
    }

    // Match client documents by email if any
    let clientIds = [];
    if (userEmail) {
      const matchingClients = await clientCollection
        .find({ email: { $regex: new RegExp(`^${userEmail.trim()}$`, "i") } })
        .project({ _id: 1 })
        .toArray();
      clientIds = matchingClients.map((c) => c._id.toString());
    }

    const orConditions = [];
    if (uid) orConditions.push({ uid });
    if (userEmail) {
      orConditions.push({ "epsData.CustomerEmail": { $regex: new RegExp(`^${userEmail.trim()}$`, "i") } });
      orConditions.push({ "clientEmail": { $regex: new RegExp(`^${userEmail.trim()}$`, "i") } });
    }
    if (clientIds.length > 0) {
      orConditions.push({ clientId: { $in: clientIds } });
    }

    const query = orConditions.length > 0 ? { $or: orConditions } : {};
    const orders = await orderCollection
      .find(query)
      .sort({ createdAt: -1 })
      .toArray();

    const stats = {
      total: orders.length,
      pending: orders.filter((o) => (o.status || "").toLowerCase() === "pending").length,
      processing: orders.filter((o) => (o.status || "").toLowerCase() === "processing").length,
      completed: orders.filter((o) => (o.status || "").toLowerCase() === "completed").length,
      cancelled: orders.filter((o) => (o.status || "").toLowerCase() === "cancelled").length,
      totalSpent: orders
        .filter((o) => o.payment === "Success")
        .reduce((sum, o) => sum + (Number(o.amount) || Number(o.price) || 0), 0),
      totalDue: orders.reduce((sum, o) => {
        const p = Number(o.price) || 0;
        const d = Number(o.discount) || 0;
        const a = Number(o.amount) || 0;
        const due = p - d - a;
        return sum + (due > 0 && o.payment !== "Success" ? due : 0);
      }, 0),
    };

    const enrichedOrders = await Promise.all(
      orders.map(async (order) => {
        let serviceTitle = order.service;
        let planName = null;
        let planPrice = order.price || 0;

        if (order.service === "custom") {
          serviceTitle = order.serviceName || "Custom Service";
          planName = "Custom Plan";
          planPrice = order.servicePrice || order.price || 0;
        } else {
          const service = await serviceCollection.findOne({ slug: order.service });
          if (service) {
            serviceTitle = service.title;
            const plan = service.plans?.find(
              (p) => p.id?.toString() === order.planId?.toString(),
            );
            planName = plan?.planName || null;
            planPrice = order.price ?? Number(plan?.price) ?? 0;
          }
        }

        let assignedMember = null;
        if (order.assignedTo) {
          if (ObjectId.isValid(order.assignedTo)) {
            const userDoc = await userCollection.findOne({
              _id: new ObjectId(order.assignedTo),
            });
            if (userDoc) {
              assignedMember = userDoc.name || userDoc.displayName || userDoc.email;
            } else {
              const teamDoc = await teamCollection.findOne({
                _id: new ObjectId(order.assignedTo),
              });
              if (teamDoc) assignedMember = teamDoc.memberName;
            }
          }
        }

        const effectivePrice = Number(planPrice) || 0;
        const discountVal = Number(order.discount) || 0;
        const amountVal = Number(order.amount) || 0;
        const dueAmount = effectivePrice - discountVal - amountVal;

        const tasks = order.tasks || [];
        const totalTasks = tasks.length;
        const completedTasks = tasks.filter(
          (t) => t.isCompleted || t.completed,
        ).length;
        const progressPercent =
          totalTasks > 0
            ? Math.round((completedTasks / totalTasks) * 100)
            : order.status === "Completed"
              ? 100
              : order.status === "Processing"
                ? 50
                : 15;

        return {
          _id: order._id.toString(),
          orderId: order._id.toString(),
          orderUid: order.orderId || `ORD-${order._id.toString().slice(-6).toUpperCase()}`,
          serviceTitle,
          serviceSlug: order.service,
          planName,
          price: effectivePrice,
          discount: discountVal,
          amount: amountVal,
          dueAmount: dueAmount > 0 && order.payment !== "Success" ? dueAmount : 0,
          assignedMember,
          tasks,
          progressPercent,
          payment: order.payment || "Pending",
          paymentMethod: order.paymentMethod || "EPS",
          status: order.status || "Pending",
          createdAt: order.createdAt,
          deadline: order.deadline || null,
          epsData: order.epsData || null,
          userName: req.user?.name || req.user?.displayName || order.epsData?.CustomerName || "Customer",
        };
      }),
    );

    return res.status(200).json({
      success: true,
      orders: enrichedOrders,
      stats,
    });
  } catch (error) {
    console.error("Get my orders error:", error);
    return res.status(500).json({ success: false, message: "Failed to fetch customer orders" });
  }
};

// Add internal note to order
export const addOrderNote = async (req, res) => {
  const { orderId, text } = req.body;
  const authorUser = req.user;

  try {
    if (!orderId || !text || text.trim() === "") {
      return res
        .status(400)
        .json({ success: false, message: "Order ID and note text are required" });
    }

    const orderQuery = ObjectId.isValid(orderId)
      ? { $or: [{ _id: new ObjectId(orderId) }, { orderId }] }
      : { orderId };

    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    let authorName = authorUser?.name || authorUser?.displayName || authorUser?.email || "Staff";
    let authorRole = "member";
    if (authorUser?.email) {
      const dbUser = await userCollection.findOne({ email: authorUser.email });
      if (dbUser) {
        authorName = dbUser.name || dbUser.displayName || authorName;
        authorRole = dbUser.role || authorRole;
      }
    }

    const newNote = {
      _id: new Date().getTime().toString(),
      text: text.trim(),
      author: authorName,
      authorEmail: authorUser?.email || "",
      authorRole,
      createdAt: new Date(),
    };

    // Save directly to the order
    await orderCollection.updateOne(
      { _id: order._id },
      { $push: { internalNotes: newNote } }
    );

    // Sync to conversation collection if linked to a room or client
    const convQuery = order.roomId
      ? { roomId: order.roomId }
      : order.clientId
      ? { clientId: order.clientId }
      : null;

    if (convQuery) {
      await conversationCollection.updateOne(convQuery, {
        $push: {
          internalNotes: {
            ...newNote,
            text: `[Order #${order.orderId || orderId}]: ${newNote.text}`,
          },
        },
      });
    }

    return res.status(200).json({
      success: true,
      message: "Internal note added successfully",
      note: newNote,
    });
  } catch (error) {
    console.error("Add order note error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to add internal note" });
  }
};

// Delete internal note from order
export const deleteOrderNote = async (req, res) => {
  const { orderId, noteId } = req.body;

  try {
    if (!orderId || !noteId) {
      return res
        .status(400)
        .json({ success: false, message: "Order ID and note ID are required" });
    }

    const orderQuery = ObjectId.isValid(orderId)
      ? { $or: [{ _id: new ObjectId(orderId) }, { orderId }] }
      : { orderId };

    const order = await orderCollection.findOne(orderQuery);
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    await orderCollection.updateOne(
      { _id: order._id },
      { $pull: { internalNotes: { _id: noteId } } }
    );

    const convQuery = order.roomId
      ? { roomId: order.roomId }
      : order.clientId
      ? { clientId: order.clientId }
      : null;

    if (convQuery) {
      await conversationCollection.updateOne(convQuery, {
        $pull: { internalNotes: { _id: noteId } },
      });
    }

    return res
      .status(200)
      .json({ success: true, message: "Note deleted successfully" });
  } catch (error) {
    console.error("Delete order note error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Failed to delete internal note" });
  }
};

