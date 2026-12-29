type Schema = Record<string, unknown>;

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
});
const arr = (items: Schema): Schema => ({ type: "array", items });
const str = (): Schema => ({ type: "string" });
const num = (): Schema => ({ type: "number" });
const int = (): Schema => ({ type: "integer" });
const bool = (): Schema => ({ type: "boolean" });
const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: "null" }] });
const enumOf = (values: string[]): Schema => ({ type: "string", enum: values });
const record = (values: Schema): Schema => ({ type: "object", additionalProperties: values });

const loveVoteBucket = enumOf(["below_14", "at_least_14"]);
const phase = enumOf(["registration", "submission_1", "submission_2", "submission_buffer", "guess"]);
const track = enumOf(["normal", "j", "exhibition"]);

const guessChartFields: Record<string, Schema> = {
  id: int(),
  title: str(),
  author: str(),
  designer: str(),
  level: str(),
  lane: str(),
  guess_group_key: str(),
  designer_guess_group: str(),
  source_submission_type: str(),
  source_submission_id: nullable(int()),
  source_level_slot: str(),
  cover_path: str(),
  cover_thumb_path: str(),
  storage_path: str(),
  is_self_selected: bool(),
  plays: int(),
  created_at: str(),
  love_votes: int(),
  funny_votes: int(),
  my_votes: arr(str()),
  love_vote_bucket: loveVoteBucket,
  love_vote_bucket_override: nullable(loveVoteBucket),
  love_vote_bucket_auto: loveVoteBucket,
  track_duration_seconds: nullable(num()),
  is_long_track: bool(),
  can_download: bool(),
  can_vote: bool(),
  can_comment: bool(),
  can_author_guess: bool(),
  can_preview: bool(),
};

const guessChartRequired = [
  "id",
  "title",
  "author",
  "designer",
  "level",
  "lane",
  "guess_group_key",
  "source_submission_type",
  "cover_path",
  "is_self_selected",
  "plays",
  "created_at",
  "love_votes",
  "funny_votes",
  "my_votes",
  "love_vote_bucket",
];

export const extraSchemas: Record<string, Record<string, unknown>> = {
  GuessChartRead: obj(guessChartFields, guessChartRequired),
  ArchiveChartRead: obj(
    {
      ...guessChartFields,
      event_id: int(),
      event_name: str(),
      submitter_user_id: nullable(int()),
      submitter_label: str(),
    },
    [...guessChartRequired, "event_id", "event_name", "submitter_user_id", "submitter_label"],
  ),
  SongCreate: obj(
    {
      song_name: str(),
      artist: str(),
      song_type: str(),
      remark: str(),
      acknowledge_ban_warning: bool(),
    },
    ["song_name", "artist"],
  ),
  BanCheckResponse: obj(
    {
      status: enumOf(["exact", "review", "clear", "unavailable"]),
      matches: arr(ref("BanMatchRead")),
      import_id: nullable(int()),
    },
    ["status"],
  ),
  DrawAssignmentRead: obj(
    {
      id: int(),
      assigned_to: ref("PublicUserRead"),
      song: ref("SongRead"),
      created_at: str(),
      status: enumOf(["active", "returned", "replaced"]),
      draw_kind: enumOf(["initial", "swap"]),
      replaces_assignment_id: nullable(int()),
    },
    ["id", "assigned_to", "song", "created_at"],
  ),
  SwapAssignmentRead: obj(
    {
      id: int(),
      assigned_to: ref("PublicUserRead"),
      song: ref("SongRead"),
      created_at: str(),
      status: enumOf(["active", "returned", "replaced"]),
      draw_kind: enumOf(["initial", "swap"]),
      replaces_assignment_id: nullable(int()),
      selected: bool(),
      can_swap: bool(),
      has_submission: bool(),
    },
    ["id", "assigned_to", "song", "created_at", "selected", "can_swap", "has_submission"],
  ),
  AdminDrawStatsRead: obj(
    {
      assignments: int(),
      assigned_users: int(),
      has_submission: bool(),
      can_redraw: bool(),
    },
    ["assignments", "assigned_users", "has_submission", "can_redraw"],
  ),
  SwapRollItemRead: obj(
    {
      id: int(),
      position: int(),
      original: ref("DrawAssignmentRead"),
      replacement: nullable(ref("DrawAssignmentRead")),
    },
    ["id", "position", "original"],
  ),
  SwapRollRead: obj(
    {
      id: int(),
      round_id: int(),
      status: str(),
      created_at: str(),
      items: arr(ref("SwapRollItemRead")),
    },
    ["id", "status", "created_at", "items"],
  ),
  SwapMeRead: obj(
    {
      is_open: bool(),
      active_phase: nullable(phase),
      round: nullable(
        obj(
          {
            id: int(),
            status: str(),
            round_kind: str(),
            starts_at: str(),
            ends_at: str(),
            roll_count: int(),
            finalized_at: nullable(str()),
          },
          ["id", "status", "round_kind", "starts_at", "ends_at", "roll_count"],
        ),
      ),
      assignments: arr(ref("SwapAssignmentRead")),
      last_roll: nullable(ref("SwapRollRead")),
    },
    ["is_open", "active_phase", "assignments"],
  ),
  SwapAuditAssignmentRead: obj(
    {
      id: int(),
      song: ref("SongRead"),
      status: str(),
      draw_kind: str(),
      created_at: str(),
    },
    ["id", "song", "status", "draw_kind", "created_at"],
  ),
  SwapAuditItemRead: obj(
    {
      position: int(),
      original: ref("SwapAuditAssignmentRead"),
      replacement: nullable(ref("SwapAuditAssignmentRead")),
    },
    ["position", "original"],
  ),
  SwapAuditRequestRead: obj(
    {
      id: int(),
      round_id: int(),
      user: ref("UserRead"),
      status: str(),
      created_at: str(),
      items: arr(ref("SwapAuditItemRead")),
    },
    ["id", "user", "status", "items"],
  ),
  SwapAuditRoundRead: obj(
    {
      id: int(),
      status: str(),
      round_kind: str(),
      starts_at: str(),
      ends_at: str(),
      random_seed: str(),
      finalized_at: nullable(str()),
      roll_count: int(),
    },
    ["id", "status", "round_kind", "starts_at", "ends_at", "roll_count"],
  ),
  SwapAuditRead: obj(
    {
      round: nullable(ref("SwapAuditRoundRead")),
      rounds: arr(ref("SwapAuditRoundRead")),
      requests: arr(ref("SwapAuditRequestRead")),
      message: str(),
    },
    ["round", "rounds", "requests"],
  ),
  DesignerGuessOverview: obj(
    {
      can_guess: bool(),
      candidates: arr(obj({ user_id: int(), display_id: str() }, ["user_id", "display_id"])),
      states: arr(obj({ chart_id: int(), guessed_user_id: nullable(int()) }, ["chart_id"])),
    },
    ["can_guess", "candidates", "states"],
  ),
  AuthorCandidateAdmin: obj(
    {
      user: ref("UserRead"),
      song_count: int(),
      selected: bool(),
      display_id: str(),
    },
    ["user", "song_count", "selected", "display_id"],
  ),
  GuessImportIssueRead: obj(
    {
      id: int(),
      source_type: str(),
      file_name: str(),
      issue_type: str(),
      message: str(),
      created_at: str(),
    },
    ["id", "source_type", "file_name", "issue_type", "message", "created_at"],
  ),
  GuessImportSummary: obj(
    {
      message: str(),
      scanned: int(),
      created: int(),
      updated: int(),
      deleted: int(),
      issues: int(),
    },
    ["message", "scanned", "created", "updated", "deleted", "issues"],
  ),
  GuessStats: obj(
    {
      scope: enumOf(["all", "j"]),
      overview: obj(
        {
          charts: int(),
          views: int(),
          love_votes: int(),
          funny_votes: int(),
          guess_records: int(),
          counted_guesses: int(),
          correct_guesses: int(),
          accuracy: nullable(num()),
          users_guessing: int(),
          users_guessed: int(),
        },
        ["charts", "views", "love_votes", "funny_votes", "guess_records", "counted_guesses", "correct_guesses", "accuracy", "users_guessing", "users_guessed"],
      ),
      chart_stats: arr(record({})),
      user_stats: arr(record({})),
      candidate_stats: arr(record({})),
      author_stats: arr(record({})),
      guess_details: arr(record({})),
    },
    ["scope", "overview", "chart_stats", "user_stats", "candidate_stats", "author_stats"],
  ),
  GuessStatsDetails: obj(
    {
      items: arr(record({})),
      total: int(),
      limit: int(),
      offset: int(),
    },
    ["items", "total", "limit", "offset"],
  ),
  VoteMutationResponse: obj(
    {
      message: str(),
      vote_counts: obj({ love: int(), funny: int() }, ["love", "funny"]),
      my_votes: arr(str()),
      love_vote_quota: ref("LoveVoteQuotaRead"),
    },
    ["message"],
  ),
  TrackValue: track,
};
