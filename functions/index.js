const functions = require("firebase-functions");
const admin = require("firebase-admin");
const stripe = require("stripe")(functions.config().stripe.secret_key);

admin.initializeApp();
const db = admin.firestore();

// ─── 1. Cria sessão de checkout no Stripe ───────────────────────────────────
exports.createCheckoutSession = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated", "Usuário não autenticado.");
    }

    const uid = context.auth.uid;
    const userDoc = await db.collection("restaurantes").doc(uid).get();

    if (!userDoc.exists) {
        throw new functions.https.HttpsError("not-found", "Usuário não encontrado.");
    }

    const userData = userDoc.data();
    let customerId = userData.stripeCustomerId;

    if (!customerId) {
        const customer = await stripe.customers.create({
            email: userData.email,
            metadata: { firebaseUid: uid }
        });
        customerId = customer.id;
        await db.collection("restaurantes").doc(uid).update({ stripeCustomerId: customerId });
    }

    const session = await stripe.checkout.sessions.create({
        customer: customerId,
        payment_method_types: ["card"],
        mode: "subscription",
        line_items: [{
            price: functions.config().stripe.price_id,
            quantity: 1
        }],
        success_url: `${data.baseUrl}/success.html?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${data.baseUrl}/cancel.html`,
        metadata: { firebaseUid: uid }
    });

    return { url: session.url };
});

// ─── 3. Abre o Portal de Cobrança do Stripe ─────────────────────────────────
exports.createPortalSession = functions.https.onCall(async (data, context) => {
    if (!context.auth) {
        throw new functions.https.HttpsError("unauthenticated", "Usuário não autenticado.");
    }

    const checkoutSession = await stripe.checkout.sessions.retrieve(data.sessionId);

    const portalSession = await stripe.billingPortal.sessions.create({
        customer: checkoutSession.customer,
        return_url: data.returnUrl
    });

    return { url: portalSession.url };
});

// ─── 2. Webhook do Stripe — libera/revoga o plano pro ───────────────────────
exports.stripeWebhook = functions.https.onRequest(async (req, res) => {
    const sig = req.headers["stripe-signature"];
    const webhookSecret = functions.config().stripe.webhook_secret;

    let event;
    try {
        event = stripe.webhooks.constructEvent(req.rawBody, sig, webhookSecret);
    } catch (err) {
        console.error("Webhook signature inválida:", err.message);
        return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    const session = event.data.object;

    if (event.type === "checkout.session.completed") {
        const uid = session.metadata?.firebaseUid;
        if (uid) {
            await db.collection("restaurantes").doc(uid).update({
                plano: "pro",
                stripeSubscriptionId: session.subscription,
                stripeCustomerId: session.customer,
                trialExpira: admin.firestore.FieldValue.delete()
            });
            console.log(`Plano pro ativado para uid: ${uid}`);
        }
    }

    if (event.type === "customer.subscription.updated") {
        console.log(`Subscription updated: ${event.id}`);
    }

    if (event.type === "customer.subscription.created") {
        console.log(`Subscription created: ${event.id}`);
    }

    if (event.type === "customer.subscription.trial_will_end") {
        console.log(`Subscription trial will end: ${event.id}`);
    }

    if (event.type === "entitlements.active_entitlement_summary.updated") {
        console.log(`Active entitlement summary updated: ${event.id}`);
    }

    if (event.type === "customer.subscription.deleted") {
        const customerId = session.customer;
        const snap = await db.collection("restaurantes")
            .where("stripeCustomerId", "==", customerId)
            .limit(1)
            .get();
        if (!snap.empty) {
            await snap.docs[0].ref.update({
                plano: "free",
                stripeSubscriptionId: admin.firestore.FieldValue.delete()
            });
            console.log(`Plano revertido para free: ${snap.docs[0].id}`);
        }
    }

    res.status(200).send("ok");
});
