import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_KEY ?? '');

// Calls into the Stripe SDK become an external node: ext:stripe.
export class PaymentService {
  async charge(amountCents: number, paymentMethodId: string) {
    return stripe.paymentIntents.create({
      amount: amountCents,
      currency: 'usd',
      payment_method: paymentMethodId,
      confirm: true,
    });
  }

  async refund(chargeId: string) {
    return stripe.refunds.create({ payment_intent: chargeId });
  }
}
