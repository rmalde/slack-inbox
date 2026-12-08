'use strict';

// Notifications. Two paths, both pushed:
//   • open pages (the Mac app, a browser tab) get a `notify` server-sent event
//     and show a native notification themselves when they aren't focused;
//   • Web Push (VAPID) reaches installed PWAs (the phone's home-screen app)
//     even when nothing is open. Skipped while any page reports it's focused.

const webpush = require('web-push');

class Notifier {
  constructor({ pool, vapid, subject, log }) {
    this.pool = pool;
    this.log = log || (() => {});
    this.enabled = !!(vapid && vapid.publicKey && vapid.privateKey);
    this.publicKey = this.enabled ? vapid.publicKey : null;
    if (this.enabled) webpush.setVapidDetails(subject || 'mailto:ronak@trajectory.ai', vapid.publicKey, vapid.privateKey);
  }

  async subscribe(sub) {
    if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) throw new Error('invalid subscription');
    await this.pool.query(`INSERT INTO push_subscriptions (endpoint, sub) VALUES ($1, $2::jsonb)
      ON CONFLICT (endpoint) DO UPDATE SET sub = EXCLUDED.sub`, [sub.endpoint, JSON.stringify(sub)]);
  }

  async unsubscribe(endpoint) {
    await this.pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  }

  async send(payload) {
    if (!this.enabled) return;
    const subs = (await this.pool.query('SELECT endpoint, sub FROM push_subscriptions')).rows;
    await Promise.all(subs.map(async ({ endpoint, sub }) => {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) await this.unsubscribe(endpoint).catch(() => {});
        else this.log('push', e.statusCode || e.message);
      }
    }));
  }
}

module.exports = { Notifier };
