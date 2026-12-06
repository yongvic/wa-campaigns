import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { addOptOuts, isOptedOut, listOptOuts, removeOptOut } from '../campaigns.js';
import { config, MAX_RECIPIENTS_PER_CAMPAIGN } from '../config.js';
import { badRequest } from '../errors.js';
import { normalizePhoneList } from '../phone.js';
import { pagination, readList } from './util.js';

const MAX_LINES = MAX_RECIPIENTS_PER_CAMPAIGN * 2;

export const phonesRouter = Router();
phonesRouter.use(requireAuth);

/** Preview of a pasted or imported list: what will be sent, what is wrong. Sends nothing. */
phonesRouter.post('/normalize', (req, res) => {
  const lines = readList(req.body?.lines);
  if (lines.length > MAX_LINES) {
    throw badRequest('too_many_numbers', `At most ${MAX_RECIPIENTS_PER_CAMPAIGN} numbers per campaign`, {
      max: MAX_RECIPIENTS_PER_CAMPAIGN,
    });
  }
  const result = normalizePhoneList(lines, config.defaultCountry);
  res.json({ ...result, optedOut: result.valid.filter(isOptedOut) });
});

export const optOutsRouter = Router();
optOutsRouter.use(requireAuth);

optOutsRouter.get('/', (req, res) => {
  const { limit, offset } = pagination(req, 50, 500);
  const q = typeof req.query.q === 'string' ? req.query.q : undefined;
  res.json(listOptOuts({ q, limit, offset }));
});

optOutsRouter.post('/', (req, res) => {
  const lines = readList(req.body?.phones);
  if (lines.length > MAX_LINES) throw badRequest('too_many_numbers', 'Too many numbers at once');
  res.json(addOptOuts(lines));
});

optOutsRouter.delete('/:phone', (req, res) => {
  removeOptOut(req.params.phone);
  res.status(204).end();
});
