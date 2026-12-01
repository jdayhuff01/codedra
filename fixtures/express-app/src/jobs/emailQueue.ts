import Queue from 'bull';
import { sendEmail } from '../lib/mailer';

export const emailQueue = new Queue<{ type: string; orderId: string }>('email');

// Anonymous callback passed to a library: key startEmailWorker/emailQueue.process.arg[0].
export function startEmailWorker() {
  emailQueue.process(async (job) => {
    await sendEmail(job.data.type, job.data.orderId);
  });
}
