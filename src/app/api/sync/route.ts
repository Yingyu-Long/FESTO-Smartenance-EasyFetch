import { syncDatabase } from '@/lib/festo/cached-repairs';
import { FestoError } from '@/lib/festo/client';
import { createOperationStream } from '@/lib/festo/export-stream';
import { NO_STORE, readBody, tokenFrom, errorResponse } from '@/lib/festo/http';

function parseSyncRequestOptions(body: unknown): {
  mode: 'full' | 'resume';
  skipSyncedWithinMinutes?: number;
} {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { mode: 'full' };
  }
  const input = body as Record<string, unknown>;
  const rawMode = input.mode ?? 'full';
  if (rawMode !== 'full' && rawMode !== 'resume') {
    throw new FestoError('The sync mode is invalid.', 400);
  }
  let skipSyncedWithinMinutes: number | undefined;
  if (input.skipSyncedWithinMinutes !== undefined && input.skipSyncedWithinMinutes !== null) {
    const minutes = Number(input.skipSyncedWithinMinutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) {
      throw new FestoError('skipSyncedWithinMinutes must be an integer between 1 and 43200.', 400);
    }
    skipSyncedWithinMinutes = minutes;
  }
  return { mode: rawMode, skipSyncedWithinMinutes };
}

export async function POST(request: Request) {
  try {
    const body = await readBody(request);
    const token = tokenFrom(request);
    const syncOptions = parseSyncRequestOptions(body);
    const stream = createOperationStream(
      (emit, signal) => syncDatabase(token, emit, signal, { triggerSource: 'manual', ...syncOptions }),
      { signal: request.signal },
    );
    return new Response(stream, { headers: { ...NO_STORE,
      'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no',
    } });
  } catch (error) { return errorResponse(error); }
}
