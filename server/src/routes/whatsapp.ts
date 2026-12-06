import { Router, type Response } from 'express';
import { requireAuth } from '../auth.js';
import { fetchGowaBinary, getLoginQr, getStatus, listContacts, logoutDevice } from '../gowa.js';
import { wakeWorker } from '../signals.js';

export const whatsappRouter = Router();
whatsappRouter.use(requireAuth);

let lastQrLink: string | null = null;

/**
 * GOWA problems are always reported as 502: passing GOWA's own 401 through would make the
 * dashboard believe its own session expired and log the user out.
 */
function gowaFailure(res: Response, err: unknown, code: string): void {
  console.error(`[whatsapp] ${code}:`, err instanceof Error ? err.message : err);
  res.status(502).json({
    error: err instanceof Error ? err.message : 'WhatsApp service unavailable',
    code,
  });
}

whatsappRouter.get('/status', async (_req, res) => {
  try {
    res.json(await getStatus());
  } catch (err) {
    gowaFailure(res, err, 'whatsapp_unavailable');
  }
});

whatsappRouter.get('/qr', async (_req, res) => {
  try {
    const login = await getLoginQr();
    lastQrLink = login.qr_link;
    res.json({ qrDuration: login.qr_duration, qrImageUrl: `/api/whatsapp/qr-image?t=${Date.now()}` });
  } catch (err) {
    gowaFailure(res, err, 'qr_unavailable');
  }
});

whatsappRouter.get('/qr-image', async (_req, res) => {
  try {
    if (!lastQrLink) lastQrLink = (await getLoginQr()).qr_link;
    const asset = await fetchGowaBinary(lastQrLink);
    res.setHeader('Content-Type', asset.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.send(asset.buffer);
  } catch (err) {
    lastQrLink = null;
    gowaFailure(res, err, 'qr_unavailable');
  }
});

whatsappRouter.get('/contacts', async (_req, res) => {
  try {
    res.json(await listContacts());
  } catch (err) {
    gowaFailure(res, err, 'contacts_unavailable');
  }
});

whatsappRouter.post('/logout', async (_req, res) => {
  try {
    await logoutDevice();
    lastQrLink = null;
    // Running campaigns pause on their own at the next recipient.
    wakeWorker();
    res.json({ ok: true });
  } catch (err) {
    gowaFailure(res, err, 'logout_failed');
  }
});
