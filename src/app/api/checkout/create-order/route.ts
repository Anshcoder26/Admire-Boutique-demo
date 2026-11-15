import { NextRequest, NextResponse, after } from "next/server";
import { countPendingCodOrders, createOrder, rememberCheckoutAddress, validateUserSessionToken, getProductById, getProductByName, getOrderByNumber, generateOrderNumber, generateTrackingId, DELIVERY_PARTNER, DELIVERY_ESTIMATE, AWAITING_PAYMENT_STATUS } from "@/lib/db";
import { cancelAwaitingOrdersForCustomer, sweepExpiredOrders } from "@/lib/payments";
import { computePaymentExpiry } from "@/lib/payment-utils";
import { notifyCodOrderPlaced } from "@/lib/notifications/cod-order";
import { normalizeIndianMobile } from "@/lib/phone";
import { AUTH_RATE_LIMITS } from "@/lib/auth-utils";
import { checkRateLimit, getClientIp, tooManyRequests } from "@/lib/rate-limiter";
import { MAX_PENDING_COD_ORDERS } from "@/lib/cod";

async function getUserFromRequest(request: Request) {
  // Try Authorization header first
  const authHeader = request.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.replace("Bearer ", "") : "";
  if (token) {
    return await validateUserSessionToken(token);
  }
  
  // Fall back to HTTP-only cookie
  const nextRequest = request as NextRequest;
  const cookieToken = nextRequest.cookies.get("admire-session")?.value || "";
  if (cookieToken) {
    return await validateUserSessionToken(cookieToken);
  }
  
  return null;
}

export async function POST(request: Request) {
  const user = await getUserFromRequest(request);

  if (!user) {
    return NextResponse.json({ error: "Please log in to place an order" }, { status: 401 });
  }

  const rate = await checkRateLimit(
    `checkout:${user.id}`,
    AUTH_RATE_LIMITS.checkout.maxAttempts,
    AUTH_RATE_LIMITS.checkout.windowMs
  );
  if (!rate.allowed) {
    return tooManyRequests(rate.retryAfter);
  }

  const body = (await request.json()) as {
    order_number?: string;
    items?: Array<{ productId?: string; name: string; size: string; qty: number; price: number }>; 
    subtotal?: number;
    shipping?: number;
    discount?: number;
    total?: number;
    payment_method?: string;
    address?: { id?: string; label?: string; full_name?: string; phone?: string; line1?: string; line2?: string; city?: string; state?: string; pincode?: string; country?: string };
  };

  if (!body.items || body.items.length === 0) {
    return NextResponse.json({ error: "Order requires items" }, { status: 400 });
  }

  // Accept the two supported payment method values.
  const paymentMethod = body.payment_method;
  if (paymentMethod !== "Razorpay" && paymentMethod !== "Cash on Delivery") {
    return NextResponse.json(
      { error: "Please choose Razorpay or Cash on Delivery." },
      { status: 400 }
    );
  }
  // The advance request goes to this number on WhatsApp.
  if (paymentMethod === "Cash on Delivery" && !normalizeIndianMobile(body.address?.phone)) {
    return NextResponse.json({ error: "Please enter a valid 10-digit mobile number for Cash on Delivery." }, { status: 400 });
  }
  if (paymentMethod === "Razorpay" && !(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET)) {
    return NextResponse.json(
      { error: "Razorpay is not configured for this environment. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to the deployment environment." },
      { status: 400 }
    );
  }

  try {
    // Release stock held by expired unpaid orders before checking availability.
    await sweepExpiredOrders();
    // A new checkout replaces the customer's earlier unpaid online attempt
    // (e.g. they retried or changed the address), so
    // abandoned attempts don't pile up as duplicate orders holding stock.
    await cancelAwaitingOrdersForCustomer(user.id);

    // FIX P1 + P2: Validate items and enrich with database data
    const validatedItems = await Promise.all(
      body.items.map(async (item) => {
        // Get productId if missing (P1: Missing productId fallback)
        let productId = item.productId;
        if (!productId) {
          const product = await getProductByName(item.name);
          if (!product) {
            throw new Error(`Product "${item.name}" not found in database`);
          }
          productId = product.id;
        }

        // Get current product data to validate price (P2: Price validation)
        const product = await getProductById(productId);
        if (!product) {
          throw new Error(`Product with ID "${productId}" not found`);
        }

        if (product.isSoldOut) {
          throw new Error(`Product "${product.name}" is currently sold out`);
        }

        // Validate quantity is a positive integer within allowed range (security).
        // Reject non-numeric/NaN values explicitly so they cannot slip past the
        // range comparison and corrupt the computed subtotal.
        if (!Number.isInteger(item.qty) || item.qty <= 0 || item.qty > 10) {
          throw new Error(`Invalid quantity: ${item.qty}. Must be a whole number between 1 and 10`);
        }

        // Use database price to prevent price tampering
        return {
          productId,
          name: product.name,
          size: item.size,
          qty: item.qty,
          price: product.price, // Use current DB price, not cart price
        };
      })
    );

    // FIX P4/P3: Order numbers are generated server-side (never trust the
    // client's timestamp-based value, which is spoofable and can collide).
    // Retry a few times in the astronomically unlikely event of a collision.
    let orderNumber = generateOrderNumber();
    for (let attempt = 0; attempt < 5; attempt++) {
      const clash = await getOrderByNumber(orderNumber);
      if (!clash) break;
      orderNumber = generateOrderNumber();
    }

    // FIX P3: Address validation and persistence
    if (!body.address || !body.address.line1 || !body.address.city) {
      return NextResponse.json(
        { error: "Shipping address is required" },
        { status: 400 }
      );
    }

    // Recompute all money values server-side from validated items to prevent
    // total/subtotal tampering (client-supplied amounts are never trusted).
    const computedSubtotal = validatedItems.reduce(
      (sum, item) => sum + item.price * item.qty,
      0
    );
    const computedShipping = computedSubtotal > 2499 ? 0 : 149;
    const computedDiscount = 0; // No coupon system yet; discounts stay server-controlled.
    const computedTotal = computedSubtotal + computedShipping - computedDiscount;
    const isCod = paymentMethod === "Cash on Delivery";
    if (isCod && computedTotal <= 500) {
      return NextResponse.json({ error: "COD orders require a minimum order total above ₹500 because a ₹500 advance is required." }, { status: 400 });
    }
    if (isCod) {
      // Unconfirmed COD orders hold stock and send WhatsApp messages, so cap them.
      if ((await countPendingCodOrders(user.id)) >= MAX_PENDING_COD_ORDERS) {
        return NextResponse.json({ error: "You already have COD orders waiting for the ₹500 advance. Please pay for those first, or contact us." }, { status: 409 });
      }
      const codPhoneRate = await checkRateLimit(
        `cod-phone:${normalizeIndianMobile(body.address.phone)}`,
        AUTH_RATE_LIMITS.codPhone.maxAttempts,
        AUTH_RATE_LIMITS.codPhone.windowMs
      );
      const codIpRate = await checkRateLimit(
        `cod-ip:${getClientIp(request)}`,
        AUTH_RATE_LIMITS.codIp.maxAttempts,
        AUTH_RATE_LIMITS.codIp.windowMs
      );
      if (!codPhoneRate.allowed || !codIpRate.allowed) {
        return NextResponse.json({ error: "Too many Cash on Delivery orders for now. Please try again later, choose Pay online, or contact us." }, { status: 429 });
      }
    }

    const order = await createOrder(user.id, {
      order_number: orderNumber,
      // COD orders remain unconfirmed until the ₹500 advance is received and verified.
      status: isCod ? "Awaiting COD Advance" : AWAITING_PAYMENT_STATUS,
      payment_expires_at: isCod ? null : computePaymentExpiry(),
      subtotal: computedSubtotal,
      shipping: computedShipping,
      discount: computedDiscount,
      total: computedTotal,
      payment_status: "Pending",
      payment_method: paymentMethod,
      cod_advance_amount: isCod ? 500 : 0,
      cod_advance_status: isCod ? "Pending" : "Not Required",
      delivery_partner: DELIVERY_PARTNER,
      tracking_id: generateTrackingId(),
      estimated_delivery: DELIVERY_ESTIMATE,
      items: validatedItems,
      address: body.address,
    });

    // Online orders are announced after payment is verified (see the Razorpay
    // verify route), so abandoned payments don't trigger a "confirmed" message.
    // COD orders ask for the advance straight away.
    if (isCod) after(() => notifyCodOrderPlaced(order.id));
    // Save the address for next time; a failure here never affects the order.
    const orderAddress = body.address;
    after(() =>
      rememberCheckoutAddress(user.id, orderAddress).catch((error) =>
        console.error("[CHECKOUT] Couldn't save the address:", error instanceof Error ? error.message : error)
      )
    );

    return NextResponse.json({ success: true, order });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create order";
    console.error("[CHECKOUT] Error:", message);
    
    // Check if it's a stock error
    if (message.includes("Insufficient stock")) {
      return NextResponse.json({ error: message }, { status: 409 });
    }

    if (message.includes("sold out")) {
      return NextResponse.json({ error: message }, { status: 409 });
    }
    
    // Check if it's a duplicate order error
    if (message.includes("Order already exists")) {
      return NextResponse.json({ error: message }, { status: 409 });
    }
    
    // Other validation errors
    if (message.includes("not found") || message.includes("Invalid") || message.includes("required")) {
      return NextResponse.json({ error: message }, { status: 400 });
    }
    
    return NextResponse.json({ error: message || "Failed to create order" }, { status: 500 });
  }
}
