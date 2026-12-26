import type { CreatePaymentResult, VerifiedPaymentEvent } from "@imagora/payments";
import type { Order } from "@imagora/shared";
import type { ApiRouteApp, ApiRouteContext } from "./types.js";

export function registerOrderRoutes(app: ApiRouteApp, context: ApiRouteContext): void {
  const {
    AppError,
    applyPaymentSucceeded,
    assertFeatureEnabled,
    assertMockPaymentAllowed,
    assertPaymentProviderEnabled,
    createOrderSchema,
    envelope,
    envNumber,
    findCheckoutUrl,
    findOrderByClientRequestId,
    mustFindCreditAccount,
    mustFindOwnOrder,
    optionalPaginationSchema,
    orderParamSchema,
    payloadRecord,
    paymentProvider,
    paymentWebhookParamSchema,
    randomUUID,
    requireSession,
    routeLabel,
    runOrderMaintenance,
    store,
    webhookSignature
  } = context;

  async function persistCheckout(
    userId: string,
    orderId: string,
    payment: CreatePaymentResult,
    clientRequestId?: string
  ): Promise<{ order: Order; checkoutUrl: string }> {
    return store.update((data) => {
      const order = mustFindOwnOrder(data, userId, orderId);
      const existingCheckoutUrl = findCheckoutUrl(data, order);
      if (existingCheckoutUrl) {
        return { order, checkoutUrl: existingCheckoutUrl };
      }

      const now = new Date().toISOString();
      order.paymentIntentId = payment.paymentIntentId;
      order.updatedAt = now;
      const providerEventId = `checkout:${payment.paymentIntentId}`;
      if (
        !data.paymentEvents.some(
          (event) => event.provider === payment.provider && event.providerEventId === providerEventId
        )
      ) {
        data.paymentEvents.push({
          id: randomUUID(),
          provider: payment.provider,
          providerEventId,
          orderId: order.id,
          eventType: "checkout.created",
          payload: {
            checkoutUrl: payment.checkoutUrl,
            paymentIntentId: payment.paymentIntentId,
            orderId: order.id,
            orderNo: order.orderNo,
            amountCents: order.amountCents,
            currency: order.currency,
            ...(clientRequestId ? { clientRequestId } : {})
          },
          processedAt: now,
          createdAt: now
        });
      }
      return { order, checkoutUrl: payment.checkoutUrl };
    });
  }

  async function maintainUserOrders(userId: string) {
    const now = new Date();
    const ttlMs = envNumber("ORDER_PENDING_TTL_MINUTES", 30) * 60_000;
    const closedExpiredOrders =
      ttlMs > 0
        ? await store.closeExpiredUserOrders(userId, new Date(now.getTime() - ttlMs).toISOString(), now.toISOString())
        : 0;
    // 全库对账、积分过期和任务清理由已有后台维护处理，用户 GET 只关闭自己的过期订单。
    return {
      closedExpiredOrders,
      reconciledPaidOrders: 0,
      reconciledPaymentEvents: 0,
      expiredCredits: 0,
      failedPendingGenerationTasks: 0,
      failedRunningGenerationTasks: 0,
      reconciledGenerationRefunds: 0,
      refundedGenerationCredits: 0
    };
  }

  app.get("/api/plans", async (request) => {
    return envelope(request, {
      plans: context.featureFlags().payments ? await store.readActivePlans() : []
    });
  });

  app.post("/api/orders", async (request, reply) => {
    assertFeatureEnabled("payments");
    const { user } = await requireSession(request);
    const input = createOrderSchema.parse(request.body);
    assertPaymentProviderEnabled(input.paymentProvider);
    const reservation = await store.update((data) => {
      runOrderMaintenance(data);
      const duplicate = findOrderByClientRequestId(data, user.id, input.clientRequestId);
      if (duplicate) {
        if (duplicate.planId !== input.planId || duplicate.paymentProvider !== input.paymentProvider) {
          throw new AppError("CONFLICT", "clientRequestId has already been used for another order", 409);
        }
        const duplicatePlan = data.plans.find((item) => item.id === duplicate.planId);
        if (!duplicatePlan) {
          throw new AppError("PLAN_UNAVAILABLE", "Plan is not available", 404);
        }
        return {
          order: duplicate,
          plan: duplicatePlan,
          checkoutUrl: findCheckoutUrl(data, duplicate),
          isNew: false
        };
      }
      const plan = data.plans.find((item) => item.id === input.planId && item.status === "ACTIVE");
      if (!plan) {
        throw new AppError("PLAN_UNAVAILABLE", "Plan is not available", 404);
      }
      const now = new Date().toISOString();
      const order: Order = {
        id: randomUUID(),
        userId: user.id,
        planId: plan.id,
        orderNo: `IM${Date.now()}${Math.floor(Math.random() * 900 + 100)}`,
        amountCents: plan.priceCents,
        currency: plan.currency,
        paymentProvider: input.paymentProvider,
        paymentIntentId: null,
        status: "PENDING",
        paidAt: null,
        createdAt: now,
        updatedAt: now
      };
      data.orders.push(order);
      data.paymentEvents.push({
        id: randomUUID(),
        provider: input.paymentProvider,
        providerEventId: `checkout-requested:${order.id}`,
        orderId: order.id,
        eventType: "checkout.requested",
        payload: {
          clientRequestId: input.clientRequestId,
          orderId: order.id,
          orderNo: order.orderNo,
          amountCents: order.amountCents,
          currency: order.currency
        },
        processedAt: now,
        createdAt: now
      });
      return { order, plan, checkoutUrl: null, isNew: true };
    });

    if (reservation.checkoutUrl || input.paymentProvider !== paymentProvider.name) {
      if (reservation.isNew) reply.status(201);
      return envelope(request, {
        order: reservation.order,
        plan: reservation.plan,
        checkoutUrl: reservation.checkoutUrl
      });
    }

    const payment = await paymentProvider.createPayment({
      orderId: reservation.order.id,
      orderNo: reservation.order.orderNo,
      amountCents: reservation.order.amountCents,
      currency: reservation.order.currency,
      idempotencyKey: `checkout_${reservation.order.id}`
    });
    const checkout = await persistCheckout(user.id, reservation.order.id, payment, input.clientRequestId);
    if (reservation.isNew) reply.status(201);
    return envelope(request, {
      order: checkout.order,
      plan: reservation.plan,
      checkoutUrl: checkout.checkoutUrl
    });
  });

  app.get("/api/orders", async (request) => {
    const { user } = await requireSession(request);
    const query = optionalPaginationSchema.parse(request.query);
    const maintenance = await maintainUserOrders(user.id);
    const { orders } = await store.readOrders({ userId: user.id, limit: query.limit });
    return envelope(request, { orders, maintenance });
  });

  app.get("/api/orders/:orderId", async (request) => {
    const { user } = await requireSession(request);
    const { orderId } = orderParamSchema.parse(request.params);
    // 先检查归属，越权详情请求不能触发维护写入。
    const existing = await store.readOrders({ userId: user.id, orderId, limit: 1 });
    if (!existing.orders.length) throw new AppError("NOT_FOUND", "Order was not found", 404);
    const maintenance = await maintainUserOrders(user.id);
    const data = maintenance.closedExpiredOrders
      ? await store.readOrders({ userId: user.id, orderId, limit: 1 })
      : existing;
    return envelope(request, { order: data.orders[0], plan: data.plans[0], maintenance });
  });

  app.post("/api/orders/:orderId/pay", async (request) => {
    assertFeatureEnabled("payments");
    const { user } = await requireSession(request);
    const { orderId } = orderParamSchema.parse(request.params);
    const preparation = await store.update((data) => {
      runOrderMaintenance(data);
      const order = mustFindOwnOrder(data, user.id, orderId);
      if (order.status === "PAID") {
        return {
          kind: "response" as const,
          response: envelope(request, {
            order,
            balanceAfter: mustFindCreditAccount(data, user.id).balance,
            checkoutUrl: null
          })
        };
      }
      if (order.status !== "PENDING") {
        throw new AppError("ORDER_NOT_PAYABLE", "Order is not payable", 400);
      }
      if (order.paymentProvider !== paymentProvider.name) {
        throw new AppError("VALIDATION_ERROR", "Payment provider is not enabled", 400);
      }
      if (order.paymentProvider !== "mock") {
        const checkoutUrl = findCheckoutUrl(data, order);
        return checkoutUrl
          ? { kind: "checkout" as const, order: { ...order }, checkoutUrl }
          : { kind: "create-checkout" as const, order: { ...order } };
      }
      assertMockPaymentAllowed();
      const result = applyPaymentSucceeded(data, {
        provider: order.paymentProvider,
        providerEventId: `mock:${order.id}:paid`,
        orderId: order.id,
        orderNo: order.orderNo,
        eventType: "payment.succeeded",
        amountCents: order.amountCents,
        currency: order.currency,
        paymentIntentId: order.paymentIntentId,
        requestId: request.requestId ?? null,
        route: routeLabel(request),
        payload: {
          mock: true,
          orderId: order.id,
          orderNo: order.orderNo,
          amountCents: order.amountCents,
          currency: order.currency
        }
      });
      return {
        kind: "response" as const,
        response: envelope(request, { order: result.order, balanceAfter: result.balanceAfter, checkoutUrl: null })
      };
    });

    if (preparation.kind === "response") return preparation.response;
    if (preparation.kind === "checkout") {
      return envelope(request, { order: preparation.order, checkoutUrl: preparation.checkoutUrl });
    }

    const payment = await paymentProvider.createPayment({
      orderId: preparation.order.id,
      orderNo: preparation.order.orderNo,
      amountCents: preparation.order.amountCents,
      currency: preparation.order.currency,
      idempotencyKey: `checkout_${preparation.order.id}`
    });
    const checkout = await persistCheckout(user.id, preparation.order.id, payment);
    return envelope(request, { order: checkout.order, checkoutUrl: checkout.checkoutUrl });
  });

  app.post("/api/payments/webhooks/:provider", async (request) => {
    assertFeatureEnabled("payments");
    const { provider } = paymentWebhookParamSchema.parse(request.params);
    if (provider === "mock") {
      assertMockPaymentAllowed();
    }
    if (provider !== paymentProvider.name) {
      throw new AppError("VALIDATION_ERROR", "Payment provider is not enabled", 400);
    }

    let event: VerifiedPaymentEvent;
    try {
      event = await paymentProvider.verifyWebhook(request.body, webhookSignature(request));
    } catch (error) {
      throw new AppError(
        "VALIDATION_ERROR",
        error instanceof Error ? error.message : "Invalid payment webhook payload",
        400
      );
    }

    return store.update((data) => {
      const result = applyPaymentSucceeded(data, {
        provider: event.provider,
        providerEventId: event.providerEventId,
        orderId: event.orderId,
        orderNo: event.orderNo,
        eventType: event.eventType,
        amountCents: event.amountCents,
        currency: event.currency,
        paymentIntentId: event.paymentIntentId,
        requestId: request.requestId ?? null,
        route: routeLabel(request),
        payload: payloadRecord(request.body)
      });
      return envelope(request, result);
    });
  });
}
