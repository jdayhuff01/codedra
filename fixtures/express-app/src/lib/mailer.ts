export async function sendEmail(type: string, orderId: string): Promise<void> {
  // A real app would call an email provider here.
  console.log(`Sending ${type} for order ${orderId}`);
}
