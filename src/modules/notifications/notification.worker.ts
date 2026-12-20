import { env } from '../../config/env';
import { logger } from '../../lib/logger';
import { expireUnpaidOnlineOrders } from '../orders/order.actions.service';
import { processDueNotifications } from './notification.service';

/**
 * Background loop for the notification queue and unpaid online orders.
 *
 * The queue lives in the database, so nothing is lost when the API restarts and
 * several instances can run the worker side by side: rows are claimed with
 * `FOR UPDATE SKIP LOCKED`, and each expiry takes a row lock on the order. The
 * loop runs even when notifications are switched off, because online orders
 * still need to expire. Started from `index.ts` only; the tests call
 * `processDueNotifications` and `expireUnpaidOnlineOrders` directly so they
 * never wait on a timer.
 */
export function startNotificationWorker(): { stop: () => void } {
  if (!env.notifications.enabled) {
    logger.info(
      'Notifications are switched off (NOTIFICATIONS_ENABLED=false); the worker still expires unpaid online orders',
    );
  }

  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      const expiry = await expireUnpaidOnlineOrders();
      if (expiry.expired > 0) {
        logger.info(expiry, 'Unpaid online orders expired');
      }
      if (env.notifications.enabled) {
        const result = await processDueNotifications();
        if (result.sent > 0 || result.retrying > 0 || result.failed > 0) {
          logger.info(result, 'Notification queue run');
        }
      }
    } catch (error) {
      logger.error({ err: error }, 'Background worker run failed');
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => void tick(), env.notifications.pollIntervalMs);
  timer.unref();
  // Send anything left over from the previous boot straight away.
  void tick();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}
