import { createClientFromRequest } from 'npm:@base44/sdk@0.8.52';

import { handleWorkbench } from './shared/v7Workbench.js';

/**
 * V7 strategy workbench (docs/rebuild/v7-plan.md, phase 1): strategy library,
 * backtests with an information-only scorecard, saved runs.
 *
 * Reads public candles only. Never places an order and never touches Portfolio,
 * Trade, V6 or Strategy Lab entities.
 */
export default async function (req: Request): Promise<Response> {
  try {
    const base44 = createClientFromRequest(req);
    const user = await base44.auth.me();
    if (!user || user.role !== 'admin') return Response.json({ success: false, error: 'Forbidden' }, { status: 403 });
    const body = await req.json().catch(() => ({}));
    return Response.json({ success: true, ...(await handleWorkbench(body)) });
  } catch (error) {
    console.error('[v7Workbench] failed:', error);
    return Response.json({ success: false, error: (error as Error).message }, { status: 400 });
  }
}
