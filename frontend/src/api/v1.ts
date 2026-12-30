import type { components } from "./generated";
import { apiRequest } from "./base";
import { downloadDirect, downloadPrepared, downloadRemoteFiles } from "./downloads";
import { uploadSubmissionThroughIntent } from "./uploads";
import type { SubmissionUploadOptions } from "./uploads";
import type { Identity } from "../identity";
export { apiRequest } from "./base";
export { ApiError } from "./client";
export type { components as OpenApiComponents, paths as OpenApiPaths } from "./generated";
export { displayPersonName, formatDuration, formatMB, formatTime } from "./format";
export { submissionContentType } from "./uploads";
export type { SubmissionUploadOptions, SubmissionUploadProgress } from "./uploads";

import type { Track } from "../../../shared/contracts.ts";
export type { Track };
export type EventPhaseName = components["schemas"]["EventPhaseRead"]["phase"];

export type PhaseCapabilities = components["schemas"]["PhaseCapabilitiesRead"];
export type EventPhaseWindow = components["schemas"]["EventPhaseRead"];
export type EventPhaseSnapshotRead = components["schemas"]["EventPhaseSnapshotRead"];
export type EventPhasesRead = components["schemas"]["EventPhasesRead"];
export type EventPhasesUpdate = components["schemas"]["EventPhasesUpdate"];

export type UserRead = components["schemas"]["UserRead"];
export type PublicUserRead = components["schemas"]["PublicUserRead"];
export type AdminStoredFileRead = components["schemas"]["AdminStoredFileRead"];
export type EventRead = components["schemas"]["EventRead"];
export type EventSettingsRead = components["schemas"]["EventSettingsRead"];

export type WebhookEndpointRead = components["schemas"]["WebhookEndpointRead"];
export type WebhookIntegrationRead = components["schemas"]["WebhookIntegrationRead"];
export type WebhookCredentialsRead = components["schemas"]["WebhookCredentialsRead"];
export type EventUpdatePayload = components["schemas"]["EventUpdate"];

export type BootstrapRead = components["schemas"]["BootstrapRead"];
export type PaginatedStoredFilesRead = components["schemas"]["PaginatedStoredFilesRead"];
export type GuessAvailabilityRead = components["schemas"]["GuessAvailabilityRead"];
export type DownloadPreparation = components["schemas"]["DownloadPreparation"];

export type BackgroundAssetRead = components["schemas"]["BackgroundAssetRead"];

export type SubmissionUploadIntent = components["schemas"]["SubmissionUploadIntentRead"];
export type SubmissionProcessingJob = components["schemas"]["SubmissionProcessingJobRead"];

export type SongRead = components["schemas"]["SongRead"];

export type SongPayload = components["schemas"]["SongCreate"];

export type BanCheckStatus = components["schemas"]["BanCheckResponse"]["status"];

export type BanMatchRead = components["schemas"]["BanMatchRead"];
export type BanCheckRead = components["schemas"]["BanCheckResponse"];
export type BanSearchRead = components["schemas"]["BanSearchResponse"];
export type BanImportRead = components["schemas"]["BanImportRead"];
export type BanImportPreviewRead = components["schemas"]["BanImportPreview"];
export type StoredFileRead = components["schemas"]["StoredFileRead"];
export type SubmissionTargetRead = components["schemas"]["SubmissionTargetRead"];
export type SubmissionTargetsResponse = components["schemas"]["SubmissionTargetsResponse"];

export type DrawAssignmentRead = components["schemas"]["DrawAssignmentRead"];
export type SwapAssignmentRead = components["schemas"]["SwapAssignmentRead"];
export type AdminDrawStatsRead = components["schemas"]["AdminDrawStatsRead"];
export type SwapMode = components["schemas"]["SwapSelectionUpdate"]["mode"];
export type SwapRollItemRead = components["schemas"]["SwapRollItemRead"];
export type SwapRollRead = components["schemas"]["SwapRollRead"];
export type SwapMeRead = components["schemas"]["SwapMeRead"];
export type SwapAuditAssignmentRead = components["schemas"]["SwapAuditAssignmentRead"];
export type SwapAuditItemRead = components["schemas"]["SwapAuditItemRead"];
export type SwapAuditRequestRead = components["schemas"]["SwapAuditRequestRead"];
export type SwapAuditRoundRead = components["schemas"]["SwapAuditRoundRead"];
export type SwapAuditRead = components["schemas"]["SwapAuditRead"];

export type LoveVoteBucket = components["schemas"]["GuessChartRead"]["love_vote_bucket"];
export type LoveVoteQuotaTier = components["schemas"]["LoveVoteQuotaBucketRead"];
export type LoveVoteQuotaRead = components["schemas"]["LoveVoteQuotaRead"];
export type GuessChartRead = components["schemas"]["GuessChartRead"];
export type ArchiveEditionRead = components["schemas"]["ArchiveEditionRead"];
export type ArchiveChartRead = components["schemas"]["ArchiveChartRead"];
export type EventRotateResponse = components["schemas"]["EventRotateResponse"];
export type PreviewStatus = components["schemas"]["PreviewManifestRead"]["status"];
export type PreviewManifest = components["schemas"]["PreviewManifestRead"];
export type GuessCommentRead = components["schemas"]["GuessCommentRead"];
export type DesignerGuessOverview = components["schemas"]["DesignerGuessOverview"];
export type BatchDeleteResponse = components["schemas"]["BatchDeleteResponse"];
export type AdminResetResponse = components["schemas"]["AdminResetResponse"];
export type AuthorCandidateAdmin = components["schemas"]["AuthorCandidateAdmin"];
export type GuessImportIssueRead = components["schemas"]["GuessImportIssueRead"];
export type GuessImportSummary = components["schemas"]["GuessImportSummary"];
export type GuessStats = components["schemas"]["GuessStats"];
export type GuessStatsDetails = components["schemas"]["GuessStatsDetails"];
export type VoteMutationResponse = components["schemas"]["VoteMutationResponse"];

export const api = {
  bootstrap: (options?: RequestInit) => apiRequest<BootstrapRead>("/bootstrap", options),
  backgrounds: (options?: RequestInit) => apiRequest<BackgroundAssetRead[]>("/assets/backgrounds", options),
  login: (user_code: string, password: string) => apiRequest<{ user: UserRead }>("/auth/login", { method: "POST", body: JSON.stringify({ user_code, password }) }),
  register: (user_code: string, qq_id: string, password: string, identity = "audience") => apiRequest<{ user: UserRead }>("/auth/register", { method: "POST", body: JSON.stringify({ user_code, qq_id, password, identity }) }),
  logout: () => apiRequest<{ message: string }>("/auth/logout", { method: "POST" }),
  updateProfile: (display_name: string, identity: Identity) => apiRequest<{ user: UserRead }>("/auth/me", { method: "PUT", body: JSON.stringify({ display_name, identity }) }),
  changePassword: (old_password: string, new_password: string) => apiRequest<{ message: string }>("/auth/change-password", { method: "POST", body: JSON.stringify({ old_password, new_password }) }),
  updateEvent: (payload: EventUpdatePayload) => apiRequest<EventRead>("/admin/events/current", { method: "PUT", body: JSON.stringify(payload) }),
  rotateEvent: (payload: { name: string; slug: string; confirmation: string }) =>
    apiRequest<EventRotateResponse>("/admin/events/rotate", { method: "POST", body: JSON.stringify(payload) }),
  resetAllData: (confirmation: string) => apiRequest<AdminResetResponse>("/admin/reset", { method: "POST", body: JSON.stringify({ confirmation }) }),
  archiveEditions: (signal?: AbortSignal) => apiRequest<ArchiveEditionRead[]>("/guess-archive/editions", { signal }),
  archiveCharts: (signal?: AbortSignal) => apiRequest<ArchiveChartRead[]>("/guess-archive/charts", { signal }),
  downloadArchiveChart: (id: number) => downloadPrepared(`/guess-archive/charts/${id}/download-metadata`),
  downloadArchiveCharts: (ids: number[]) => downloadRemoteFiles(`/guess-archive/charts/download-metadata?ids=${ids.join(",")}`),
  archivePreviewManifest: (id: number, signal?: AbortSignal) => apiRequest<PreviewManifest>(`/guess-archive/charts/${id}/preview-manifest`, { signal }),
  updateEventPhases: (payload: EventPhasesUpdate) => apiRequest<EventPhasesRead>("/admin/event/phases", { method: "PUT", body: JSON.stringify(payload) }),
  guessAvailability: (options?: RequestInit) => apiRequest<GuessAvailabilityRead>("/guess-game/availability", options),

  mySongs: (signal?: AbortSignal) => apiRequest<SongRead[]>("/song-pool/me", { signal }),
  createSong: (payload: SongPayload) => apiRequest<SongRead>("/song-pool/me", { method: "POST", body: JSON.stringify(payload) }),
  updateMySong: (id: number, payload: SongPayload) => apiRequest<SongRead>(`/song-pool/me/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  deleteSong: (id: number) => apiRequest<{ message: string }>(`/song-pool/me/${id}`, { method: "DELETE" }),
  adminSongs: (signal?: AbortSignal) => apiRequest<SongRead[]>("/admin/song-pool", { signal }),
  updateSong: (id: number, payload: SongPayload) => apiRequest<SongRead>(`/admin/song-pool/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  deleteAdminSong: (id: number) => apiRequest<{ message: string }>(`/admin/song-pool/${id}`, { method: "DELETE" }),
  batchDeleteAdminSongs: (ids: number[]) => apiRequest<BatchDeleteResponse>("/admin/song-pool/batch-delete", { method: "POST", body: JSON.stringify({ ids }) }),
  exportSongs: () => downloadDirect("/admin/song-pool/export.csv", "song-pool.csv"),
  importSongs: (file: File) => {
    const form = new FormData();
    form.set("file", file);
    return apiRequest<{ message: string; updated: number }>("/admin/song-pool/import.csv", { method: "POST", body: form });
  },
  checkBan: (title: string, artist: string, signal?: AbortSignal) => apiRequest<BanCheckRead>("/banlist/check", { method: "POST", body: JSON.stringify({ title, artist }), signal }),
  searchBan: (title: string, artist: string, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (title.trim()) params.set("title", title.trim());
    if (artist.trim()) params.set("artist", artist.trim());
    return apiRequest<BanSearchRead>(`/banlist/search?${params.toString()}`, { signal });
  },
  adminBanlistImports: (signal?: AbortSignal) => apiRequest<BanImportRead[]>("/admin/banlist", { signal }),
  importBanlist: (file: File) => {
    const form = new FormData();
    form.set("file", file);
    return apiRequest<BanImportPreviewRead>("/admin/banlist/import", { method: "POST", body: form });
  },
  previewBanlist: (id: number) => apiRequest<BanImportPreviewRead>(`/admin/banlist/${id}/preview`),
  publishBanlist: (id: number) => apiRequest<BanImportRead>(`/admin/banlist/${id}/publish`, { method: "POST" }),

  myDraw: (signal?: AbortSignal) => apiRequest<DrawAssignmentRead[]>("/draw/results", { signal }),
  runDraw: () => apiRequest<DrawAssignmentRead[]>("/admin/draw", { method: "POST" }),
  adminDrawResults: (signal?: AbortSignal) => apiRequest<DrawAssignmentRead[]>("/admin/draw/results", { signal }),
  adminDrawStats: (signal?: AbortSignal) => apiRequest<AdminDrawStatsRead>("/admin/draw/stats", { signal }),
  mySwap: (signal?: AbortSignal) => apiRequest<SwapMeRead>("/swap/me", { signal }),
  rollMySwap: (assignment_ids: number[], mode: SwapMode = "return_and_draw") =>
    apiRequest<SwapMeRead>("/swap/me/roll", { method: "POST", body: JSON.stringify({ assignment_ids, mode }) }),
  swapAudit: (signal?: AbortSignal) => apiRequest<SwapAuditRead>("/admin/swap/audit", { signal }),

  submissionTargets: (signal?: AbortSignal) => apiRequest<SubmissionTargetsResponse>("/submissions/targets", { signal }),
  mySubmissions: (signal?: AbortSignal) => apiRequest<StoredFileRead[]>("/submissions", { signal }),
  uploadSubmission: (songId: number, track: Track, file: File, acknowledgeBanWarning = false, options?: SubmissionUploadOptions) => uploadSubmissionThroughIntent({ song_id: songId, track, acknowledge_ban_warning: acknowledgeBanWarning }, file, undefined, options),
  uploadExhibition: (file: File, acknowledgeBanWarning = false, options?: SubmissionUploadOptions) => uploadSubmissionThroughIntent({ track: "exhibition", acknowledge_ban_warning: acknowledgeBanWarning }, file, undefined, options),
  replaceSubmission: (id: number, track: Track, file: File, acknowledgeBanWarning = false, options?: SubmissionUploadOptions) => uploadSubmissionThroughIntent({ submission_id: id, track, acknowledge_ban_warning: acknowledgeBanWarning }, file, undefined, options),
  submissionProcessingJobs: (signal?: AbortSignal) => apiRequest<SubmissionProcessingJob[]>("/submissions/processing-jobs", { cache: "no-store", signal }),
  cancelSubmissionProcessingJob: (jobId: string) => apiRequest<SubmissionProcessingJob>(`/submissions/processing-jobs/${jobId}/cancel`, { method: "POST" }),
  updateSubmissionTrack: (id: number, track: Track) => apiRequest<StoredFileRead>(`/submissions/${id}/track`, { method: "PATCH", body: JSON.stringify({ track }) }),
  deleteSubmission: (id: number) => apiRequest<{ message: string }>(`/submissions/${id}`, { method: "DELETE" }),
  submissionPreviewManifest: (id: number, signal?: AbortSignal) => apiRequest<PreviewManifest>(`/submissions/${id}/preview-manifest`, { signal }),
  downloadSubmission: (id: number) => downloadPrepared(`/submissions/${id}/download-metadata`),
  adminSubmissions: (tracks?: Track[], limit = 50, offset = 0, signal?: AbortSignal) => {
    const params = new URLSearchParams();
    if (tracks?.length && tracks.length < 3) params.set("tracks", tracks.join(","));
    params.set("limit", String(limit));
    params.set("offset", String(offset));
    return apiRequest<PaginatedStoredFilesRead>(`/admin/submissions?${params.toString()}`, { signal });
  },
  replaceAdminSubmission: (id: number, file: File, track?: Track, options?: SubmissionUploadOptions) => uploadSubmissionThroughIntent({ track }, file, id, options),
  adminSubmissionProcessingJobs: (signal?: AbortSignal) => apiRequest<SubmissionProcessingJob[]>("/admin/submissions/processing-jobs", { cache: "no-store", signal }),
  rebuildSubmissionResources: (id: number) => apiRequest<SubmissionProcessingJob>(`/admin/submissions/${id}/resources/rebuild`, { method: "POST" }),
  deleteAdminSubmission: (id: number) => apiRequest<{ message: string }>(`/admin/submissions/${id}`, { method: "DELETE" }),
  batchDeleteAdminSubmissions: (ids: number[]) => apiRequest<BatchDeleteResponse>("/admin/submissions/batch-delete", { method: "POST", body: JSON.stringify({ ids }) }),
  downloadAdminSubmission: (id: number) => downloadPrepared(`/admin/submissions/${id}/download-metadata`),
  rebuildSubmissionPreview: (id: number) => apiRequest<PreviewManifest>(`/admin/submissions/${id}/preview/rebuild`, { method: "POST" }),
  downloadAdminSubmissions: (ids?: number[], tracks?: Track[]) => {
    const params = new URLSearchParams();
    if (ids?.length) params.set("ids", ids.join(","));
    if (tracks?.length && tracks.length < 3) params.set("tracks", tracks.join(","));
    return downloadPrepared(`/admin/submissions/download-metadata${params.size ? `?${params}` : ""}`, true);
  },

  guessCharts: (signal?: AbortSignal) => apiRequest<GuessChartRead[]>("/guess-game/charts", { signal }),
  loveVoteQuota: (signal?: AbortSignal) => apiRequest<LoveVoteQuotaRead>("/guess-game/vote-quota", { signal }),
  guessChart: (id: number) => apiRequest<GuessChartRead>(`/guess-game/charts/${id}`),
  downloadChart: (id: number) => downloadPrepared(`/guess-game/charts/${id}/download-metadata`),
  guessPreviewManifest: (id: number, signal?: AbortSignal) => apiRequest<PreviewManifest>(`/guess-game/charts/${id}/preview-manifest`, { signal }),
  downloadCharts: (ids: number[]) => downloadRemoteFiles(`/guess-game/charts/download-metadata?ids=${ids.join(",")}`),
  vote: (chart_id: number, vote_type: "love" | "funny") => apiRequest<VoteMutationResponse>("/guess-game/vote", { method: "POST", body: JSON.stringify({ chart_id, vote_type }) }),
  unvote: (chart_id: number, vote_type: "love" | "funny") => apiRequest<VoteMutationResponse>("/guess-game/vote", { method: "DELETE", body: JSON.stringify({ chart_id, vote_type }) }),
  comments: (chartId: number) => apiRequest<GuessCommentRead[]>(`/guess-game/charts/${chartId}/comments`),
  createComment: (chartId: number, content: string) => apiRequest<GuessCommentRead>(`/guess-game/charts/${chartId}/comments`, { method: "POST", body: JSON.stringify({ content }) }),
  designerGuesses: (signal?: AbortSignal) => apiRequest<DesignerGuessOverview>("/guess-game/designer-guesses", { signal }),
  saveDesignerGuess: (chartId: number, guessed_user_id: number) => apiRequest<{ message: string }>(`/guess-game/charts/${chartId}/designer-guess`, { method: "PUT", body: JSON.stringify({ guessed_user_id }) }),
  clearDesignerGuess: (chartId: number) => apiRequest<{ message: string }>(`/guess-game/charts/${chartId}/designer-guess`, { method: "DELETE" }),

  adminCharts: (signal?: AbortSignal) => apiRequest<GuessChartRead[]>("/admin/guess-game/charts", { signal }),
  importCharts: (file: File) => {
    const form = new FormData();
    form.set("file", file);
    return apiRequest<{ archive_id: number; charts: GuessChartRead[] }>("/admin/guess-game/charts/import", { method: "POST", body: form });
  },
  updateChart: (id: number, payload: components["schemas"]["GuessChartCreate"]) => apiRequest<GuessChartRead>(`/admin/guess-game/charts/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  deleteChart: (id: number) => apiRequest<{ message: string }>(`/admin/guess-game/charts/${id}`, { method: "DELETE" }),
  batchDeleteAdminCharts: (ids: number[]) => apiRequest<BatchDeleteResponse>("/admin/guess-game/charts/batch-delete", { method: "POST", body: JSON.stringify({ ids }) }),
  parseSubmissions: () => apiRequest<GuessImportSummary>("/admin/guess-game/parse-submissions", { method: "POST" }),
  importIssues: (signal?: AbortSignal) => apiRequest<GuessImportIssueRead[]>("/admin/guess-game/import-issues", { signal }),
  authorCandidates: (signal?: AbortSignal) => apiRequest<AuthorCandidateAdmin[]>("/admin/guess-game/author-candidates", { signal }),
  saveAuthorCandidates: (rows: Array<{ user_id: number; display_id: string }>) => apiRequest<{ message: string; count: number }>("/admin/guess-game/author-candidates", { method: "PUT", body: JSON.stringify({ rows }) }),
  guessStats: (scope: "all" | "j", includeDetails = true, signal?: AbortSignal) => apiRequest<GuessStats>(`/admin/guess-game/stats?scope=${scope}&include_details=${includeDetails}`, { signal }),
  guessStatsDetails: (scope: "all" | "j", limit = 50, offset = 0, signal?: AbortSignal) => apiRequest<GuessStatsDetails>(`/admin/guess-game/stats/details?scope=${scope}&limit=${limit}&offset=${offset}`, { signal }),

  webhookIntegrations: (signal?: AbortSignal) => apiRequest<WebhookIntegrationRead[]>("/admin/webhook-integrations", { signal }),
  createWebhookIntegration: (name: string) => apiRequest<WebhookCredentialsRead>("/admin/webhook-integrations", { method: "POST", body: JSON.stringify({ name }) }),
  rotateWebhookCredentials: (id: string) => apiRequest<WebhookCredentialsRead>(`/admin/webhook-integrations/${id}/rotate-credentials`, { method: "POST" }),
  testWebhookIntegration: (id: string) => apiRequest<{ event_id: string; status: string }>(`/admin/webhook-integrations/${id}/test`, { method: "POST" }),
  retryWebhookDeliveries: (id: string) => apiRequest<{ message: string; retried: number }>(`/admin/webhook-integrations/${id}/retry-failed`, { method: "POST" }),
  revokeWebhookIntegration: (id: string) => apiRequest<void>(`/admin/webhook-integrations/${id}`, { method: "DELETE" }),

  users: (signal?: AbortSignal) => apiRequest<UserRead[]>("/admin/users", { signal }),
  updateUser: (id: number, payload: { identity: string; roles: string[]; display_name: string; is_active: boolean }) => apiRequest<UserRead>(`/admin/users/${id}`, { method: "PUT", body: JSON.stringify(payload) }),
  resetPassword: (user_id: number, new_password: string) => apiRequest<{ message: string }>("/admin/users/reset-password", { method: "POST", body: JSON.stringify({ user_id, new_password }) }),
  siteStats: (signal?: AbortSignal) => apiRequest<Record<string, number>>("/admin/stats", { signal }),
};
