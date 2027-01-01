'use strict';

const express = require('express');
const { IMAGE_TYPES, MAX_IMAGE_BYTES } = require('../../server/meal-captures');

function configure(app, wares, ctx) {
  const api = express.Router();
  const credentials = { requireCredentials: true };
  const canView = ctx.authorization.isPermitted('api:meal-captures:view', credentials);
  const canCreate = ctx.authorization.isPermitted('api:meal-captures:create', credentials);
  const canDelete = ctx.authorization.isPermitted('api:meal-captures:delete', credentials);
  const analyzePermission = 'api:meal-captures:analyze';
  const canAnalyze = ctx.authorization.isPermitted(analyzePermission, credentials);
  const parseImage = wares.bodyParser.raw({
    type: IMAGE_TYPES,
    limit: MAX_IMAGE_BYTES,
    inflate: false
  });

  api.use(wares.sendJSONStatus);
  api.use(function mealCaptureHeaders(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    if (!app.enabled('api')) return res.sendJSONStatus(res, 401, 'Unauthorized', 'API access is disabled');
    next();
  });

  function handle(action) {
    return async function handleCapture(req, res) {
      try {
        await action(req, res);
      } catch (error) {
        if (error.status === 400 || error.status === 409 || error.status === 413 || error.status === 415) {
          return res.sendJSONStatus(res, error.status, 'Invalid meal capture', error.message);
        }
        console.error('Meal capture storage error', error);
        return res.sendJSONStatus(res, 500, 'Storage error', 'Unable to access meal capture storage');
      }
    };
  }

  function notFound(res) {
    return res.sendJSONStatus(res, 404, 'Meal capture not found');
  }

  api.put('/meal-captures/:id', canCreate, parseImage, handle(async function upload(req, res) {
    const contentType = (req.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
    if (!IMAGE_TYPES.includes(contentType)) {
      return res.sendJSONStatus(res, 415, 'Unsupported photo type', 'Use JPEG, PNG or WebP');
    }

    const treatmentId = req.get('X-Meal-Treatment-Id');
    if (treatmentId !== undefined) {
      const permissions = await ctx.authorization.resolveWithRequest(req);
      if (!ctx.authorization.checkMultiple('api:treatments:create', permissions.shiros)) {
        return res.sendJSONStatus(res, 401, 'Unauthorized', 'Creating a linked treatment requires treatment write access');
      }
    }
    const initialJob = ctx.mealAnalysis.initialJob();
    const result = await ctx.mealCaptures.put(req.params.id, req.body, contentType,
      req.get('X-Food-Weight-Grams'), req.get('X-Captured-At'), initialJob, treatmentId);
    res.status(result.created ? 201 : 200).json(result.capture);
    if (initialJob && result.created) ctx.mealAnalysis.wake();
  }));

  api.get('/meal-captures', canView, handle(async function list(req, res) {
    const requested = req.query.count ?? '20';
    const count = typeof requested === 'string' && /^\d+$/.test(requested) ? Number(requested) : NaN;
    if (!Number.isSafeInteger(count) || count < 1 || count > 100) {
      return res.sendJSONStatus(res, 400, 'Invalid count', 'Request 1 to 100 meal captures');
    }
    res.json(await ctx.mealCaptures.list(count));
  }));

  api.get('/meal-captures/:id', canView, handle(async function get(req, res) {
    const capture = await ctx.mealCaptures.get(req.params.id);
    if (!capture) return notFound(res);
    res.json(capture);
  }));

  api.get('/meal-captures/:id/photo', canView, handle(async function photo(req, res) {
    const original = await ctx.mealCaptures.photo(req.params.id);
    if (!original) return notFound(res);
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(original.contentType).send(original.photo);
  }));

  api.get('/meal-captures/:id/analysis', handle(async function analysis(req, res) {
    const permissions = await ctx.authorization.resolveWithRequest(req);
    if (permissions.defaults || !ctx.authorization.checkMultiple('api:meal-captures:view', permissions.shiros)) {
      return res.sendJSONStatus(res, 401, 'Unauthorized', 'Invalid/Missing');
    }
    const state = await ctx.mealAnalysis.get(req.params.id);
    if (!state) return notFound(res);
    const canReanalyze = state.enabled && ctx.authorization.checkMultiple(analyzePermission, permissions.shiros);
    res.json({ ...state, canReanalyze });
  }));

  api.post('/meal-captures/:id/analysis', canView, canAnalyze, handle(async function reanalyze(req, res) {
    if (!ctx.mealAnalysis.enabled) {
      return res.sendJSONStatus(res, 503, 'Meal analysis is disabled', 'Configure OPENROUTER_API_KEY and OPENROUTER_MODEL');
    }
    const state = await ctx.mealAnalysis.reanalyze(req.params.id);
    if (!state) return notFound(res);
    res.status(202).json({ ...state, canReanalyze: true });
  }));

  api.delete('/meal-captures/:id', canDelete, handle(async function remove(req, res) {
    if (!await ctx.mealCaptures.remove(req.params.id)) return notFound(res);
    res.status(204).end();
  }));

  api.use(function invalidImageBody(error, req, res, next) {
    if (error.status === 413) return res.sendJSONStatus(res, 413, 'Photo exceeds 8 MiB');
    if (error.status === 415) return res.sendJSONStatus(res, 415, 'Unsupported image encoding');
    if (error.status === 400) return res.sendJSONStatus(res, 400, 'Unable to read image body');
    next(error);
  });

  return api;
}

module.exports = configure;
