import { t } from "elysia";

export const submissionIdParam = t.Object({ submission_id: t.Numeric() });
export const songIdParam = t.Object({ song_id: t.Numeric() });
export const importIdParam = t.Object({ import_id: t.Numeric() });
export const userIdParam = t.Object({ user_id: t.Numeric() });
export const signedTokenParam = t.Object({ signed_token: t.String() });
export const chartIdParam = t.Object({ chart_id: t.Numeric() });
export const intentParam = t.Object({ intent_id: t.String() });
export const jobParam = t.Object({ job_id: t.String() });
export const requestIdParam = t.Object({ request_id: t.Numeric() });
export const fileParam = t.Object({ file_name: t.String() });
export const assetIdParam = t.Object({ asset_id: t.String() });
export const integrationIdParam = t.Object({ integration_id: t.String() });

export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  return `${url.protocol}//${url.host}`;
}
