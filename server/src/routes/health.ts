import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { MAX_CAPTION_LENGTH, MAX_TEXT_LENGTH } from '../campaigns.js';
import { config, MAX_RECIPIENTS_PER_CAMPAIGN } from '../config.js';
import { getDb } from '../db.js';
import { ALLOWED_EXTENSIONS_BY_KIND, MAX_BYTES_BY_KIND, MAX_CAMPAIGN_IMAGES } from '../media.js';
import { sentInLast24h } from '../worker.js';

/** Liveness for Docker: public, and says nothing about the installation. */
export const healthRouter = Router();

healthRouter.get('/', (_req, res) => {
  try {
    getDb().prepare('SELECT 1').get();
    res.json({ status: 'ok' });
  } catch {
    res.status(503).json({ status: 'error' });
  }
});

/** Settings the dashboard needs to explain limits to the user. */
export const settingsRouter = Router();
settingsRouter.use(requireAuth);

settingsRouter.get('/', (_req, res) => {
  const mb = (bytes: number) => Math.round(bytes / (1024 * 1024));
  res.json({
    version: config.version,
    defaultCountry: config.defaultCountry ?? null,
    delayMinMs: config.campaignDelayMinMs,
    delayMaxMs: config.campaignDelayMaxMs,
    dailyLimit: config.dailyLimit,
    sentLast24h: sentInLast24h(),
    maxRecipients: MAX_RECIPIENTS_PER_CAMPAIGN,
    maxImages: MAX_CAMPAIGN_IMAGES,
    maxTextLength: MAX_TEXT_LENGTH,
    maxCaptionLength: MAX_CAPTION_LENGTH,
    maxMb: {
      image: Math.min(mb(MAX_BYTES_BY_KIND.image), mb(config.mediaMaxUploadBytes)),
      video: Math.min(mb(MAX_BYTES_BY_KIND.video), mb(config.mediaMaxUploadBytes)),
      file: Math.min(mb(MAX_BYTES_BY_KIND.file), mb(config.mediaMaxUploadBytes)),
    },
    extensions: ALLOWED_EXTENSIONS_BY_KIND,
  });
});
