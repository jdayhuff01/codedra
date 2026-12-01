import { app } from './app';
import { startEmailWorker } from './jobs/emailQueue';

const port = Number(process.env.PORT ?? 3000);

startEmailWorker();
app.listen(port, () => {
  console.log(`Listening on ${port}`);
});
