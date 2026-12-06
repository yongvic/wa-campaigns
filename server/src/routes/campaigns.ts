import fs from 'node:fs';
import path from 'node:path';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { nanoid } from 'nanoid';
import { requireAuth } from '../auth.js';
import {
  cancelCampaign,
  createCampaign,
  deleteCampaign,
  getPublicCampaign,
  listPublicCampaigns,
  listRecipients,
  pauseCampaign,
  recipientsCsv,
  resumeCampaign,
  retryFailures,
} from '../campaigns.js';
import { config } from '../config.js';
import { badRequest } from '../errors.js';
import { MAX_CAMPAIGN_IMAGES, tmpRoot } from '../media.js';
import { pagination, readList } from './util.js';

export const campaignsRouter = Router();
campaignsRouter.use(requireAuth);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, tmpRoot()),
    // Random temp name: the original name is only kept as data, never used as a path.
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 10);
      cb(null, `${nanoid(16)}${ext}`);
    },
  }),
  limits: {
    fileSize: config.mediaMaxUploadBytes,
    files: MAX_CAMPAIGN_IMAGES,
    fields: 20,
    fieldSize: 2 * 1024 * 1024,
  },
});

function receiveFiles(req: Request, res: Response, next: NextFunction): void {
  upload.array('media', MAX_CAMPAIGN_IMAGES)(req, res, (err: unknown) => {
    if (!err) {
      next();
      return;
    }
    const code = (err as { code?: string }).code;
    if (code === 'LIMIT_FILE_SIZE') {
      next(
        badRequest('file_too_large', `File too large (max ${Math.round(config.mediaMaxUploadBytes / 1048576)} MB)`, {
          maxMb: Math.round(config.mediaMaxUploadBytes / 1048576),
        }),
      );
    } else if (code === 'LIMIT_FILE_COUNT' || code === 'LIMIT_UNEXPECTED_FILE') {
      next(badRequest('too_many_files', `At most ${MAX_CAMPAIGN_IMAGES} photos per campaign`, { max: MAX_CAMPAIGN_IMAGES }));
    } else if (code === 'LIMIT_FIELD_VALUE') {
      next(badRequest('request_too_large', 'Too much data in the form'));
    } else {
      next(badRequest('upload_failed', 'Upload failed'));
    }
  });
}

/**
 * Multer (busboy) reads the file name of a multipart part as latin1, while
 * browsers send UTF-8: "café.jpg" arrives as "cafÃ©.jpg". Re-decode it, and keep
 * the original if the bytes are not valid UTF-8.
 */
export function decodeUploadName(name: string): string {
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('�') ? name : decoded;
}

function unlinkQuiet(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    /* already moved into the campaign folder, or never written */
  }
}

campaignsRouter.get('/', (req, res) => {
  const { limit, offset } = pagination(req, 20, 100);
  res.json(listPublicCampaigns(limit, offset));
});

campaignsRouter.post('/', receiveFiles, (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  try {
    const campaign = createCampaign({
      message: req.body?.message,
      phones: readList(req.body?.phones),
      files: files.map(f => ({ path: f.path, originalname: decodeUploadName(f.originalname), size: f.size })),
      delayMinMs: req.body?.delayMinMs,
      delayMaxMs: req.body?.delayMaxMs,
      textPosition: req.body?.textPosition,
    });
    res.status(201).json(campaign);
  } finally {
    // Files that were accepted are already moved; this removes the rest.
    for (const f of files) unlinkQuiet(f.path);
  }
});

campaignsRouter.get('/:id', (req, res) => {
  res.json(getPublicCampaign(req.params.id));
});

campaignsRouter.get('/:id/recipients', (req, res) => {
  const { limit, offset } = pagination(req, 50, 500);
  const status = typeof req.query.status === 'string' ? req.query.status : undefined;
  res.json(listRecipients(req.params.id, { status, limit, offset }));
});

campaignsRouter.get('/:id/recipients.csv', (req, res) => {
  const csv = recipientsCsv(req.params.id);
  const safeId = req.params.id.replace(/[^A-Za-z0-9_-]/g, '');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="campaign-${safeId}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(csv);
});

campaignsRouter.post('/:id/pause', (req, res) => {
  res.json(pauseCampaign(req.params.id));
});

campaignsRouter.post('/:id/resume', (req, res) => {
  res.json(resumeCampaign(req.params.id));
});

campaignsRouter.post('/:id/cancel', (req, res) => {
  res.json(cancelCampaign(req.params.id));
});

campaignsRouter.post('/:id/retry', (req, res) => {
  res.json(retryFailures(req.params.id));
});

campaignsRouter.delete('/:id', (req, res) => {
  deleteCampaign(req.params.id);
  res.status(204).end();
});

