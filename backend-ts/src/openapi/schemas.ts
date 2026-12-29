/**
 * OpenAPI component schemas owned by the Bun backend.
 *
 * Paths, parameters, query strings, and request bodies are derived directly
 * from the Elysia route declarations. Response schemas and shared model
 * components live here so the OpenAPI document and frontend types no longer
 * depend on the old Python snapshot.
 */
import { extraSchemas } from "./extraSchemas.ts";

const baseSchemas: Record<string, Record<string, unknown>> = {
  "AdminDrawAssignmentRead": {
    "properties": {
      "assigned_to": {
        "$ref": "#/components/schemas/UserRead"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "draw_kind": {
        "default": "initial",
        "title": "Draw Kind",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "replaces_assignment_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Replaces Assignment Id"
      },
      "song": {
        "$ref": "#/components/schemas/AdminSongRead"
      },
      "status": {
        "default": "active",
        "title": "Status",
        "type": "string"
      }
    },
    "required": [
      "id",
      "assigned_to",
      "song",
      "created_at"
    ],
    "title": "AdminDrawAssignmentRead",
    "type": "object"
  },
  "AdminGuessChartRead": {
    "properties": {
      "author": {
        "title": "Author",
        "type": "string"
      },
      "can_preview": {
        "default": false,
        "title": "Can Preview",
        "type": "boolean"
      },
      "cover_path": {
        "title": "Cover Path",
        "type": "string"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "designer": {
        "title": "Designer",
        "type": "string"
      },
      "funny_votes": {
        "default": 0,
        "title": "Funny Votes",
        "type": "integer"
      },
      "guess_group_key": {
        "title": "Guess Group Key",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "is_long_track": {
        "default": false,
        "title": "Is Long Track",
        "type": "boolean"
      },
      "is_self_selected": {
        "title": "Is Self Selected",
        "type": "boolean"
      },
      "lane": {
        "title": "Lane",
        "type": "string"
      },
      "level": {
        "title": "Level",
        "type": "string"
      },
      "love_vote_bucket": {
        "enum": [
          "below_14",
          "at_least_14"
        ],
        "title": "Love Vote Bucket",
        "type": "string"
      },
      "love_vote_bucket_auto": {
        "enum": [
          "below_14",
          "at_least_14"
        ],
        "title": "Love Vote Bucket Auto",
        "type": "string"
      },
      "love_vote_bucket_override": {
        "anyOf": [
          {
            "enum": [
              "below_14",
              "at_least_14"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Love Vote Bucket Override"
      },
      "love_votes": {
        "default": 0,
        "title": "Love Votes",
        "type": "integer"
      },
      "my_votes": {
        "default": [],
        "items": {
          "type": "string"
        },
        "title": "My Votes",
        "type": "array"
      },
      "plays": {
        "title": "Plays",
        "type": "integer"
      },
      "source_level_slot": {
        "title": "Source Level Slot",
        "type": "string"
      },
      "source_submission_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Source Submission Id"
      },
      "source_submission_type": {
        "title": "Source Submission Type",
        "type": "string"
      },
      "storage_path": {
        "title": "Storage Path",
        "type": "string"
      },
      "title": {
        "title": "Title",
        "type": "string"
      },
      "track_duration_seconds": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track Duration Seconds"
      }
    },
    "required": [
      "id",
      "title",
      "author",
      "designer",
      "level",
      "lane",
      "guess_group_key",
      "source_submission_type",
      "source_submission_id",
      "source_level_slot",
      "cover_path",
      "storage_path",
      "is_self_selected",
      "plays",
      "created_at",
      "love_vote_bucket",
      "love_vote_bucket_auto"
    ],
    "title": "AdminGuessChartRead",
    "type": "object"
  },
  "AdminResetRequest": {
    "properties": {
      "confirmation": {
        "maxLength": 100,
        "minLength": 1,
        "title": "Confirmation",
        "type": "string"
      }
    },
    "required": [
      "confirmation"
    ],
    "title": "AdminResetRequest",
    "type": "object"
  },
  "AdminResetResponse": {
    "properties": {
      "deleted": {
        "additionalProperties": {
          "type": "integer"
        },
        "title": "Deleted",
        "type": "object"
      },
      "event_id": {
        "title": "Event Id",
        "type": "integer"
      },
      "event_name": {
        "title": "Event Name",
        "type": "string"
      },
      "event_slug": {
        "title": "Event Slug",
        "type": "string"
      },
      "file_cleanup_warnings": {
        "items": {
          "type": "string"
        },
        "title": "File Cleanup Warnings",
        "type": "array"
      },
      "message": {
        "title": "Message",
        "type": "string"
      }
    },
    "required": [
      "message",
      "event_id",
      "event_name",
      "event_slug"
    ],
    "title": "AdminResetResponse",
    "type": "object"
  },
  "AdminSongRead": {
    "properties": {
      "artist": {
        "title": "Artist",
        "type": "string"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "remark": {
        "title": "Remark",
        "type": "string"
      },
      "song_name": {
        "title": "Song Name",
        "type": "string"
      },
      "song_type": {
        "title": "Song Type",
        "type": "string"
      },
      "submitter": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/UserRead"
          },
          {
            "type": "null"
          }
        ]
      }
    },
    "required": [
      "id",
      "song_name",
      "artist",
      "song_type",
      "remark",
      "created_at"
    ],
    "title": "AdminSongRead",
    "type": "object"
  },
  "AdminStoredFileRead": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "title": "File Size",
        "type": "integer"
      },
      "has_readme": {
        "anyOf": [
          {
            "type": "boolean"
          },
          {
            "type": "null"
          }
        ],
        "title": "Has Readme"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "is_long_track": {
        "default": false,
        "title": "Is Long Track",
        "type": "boolean"
      },
      "preview_message": {
        "default": "",
        "title": "Preview Message",
        "type": "string"
      },
      "preview_status": {
        "anyOf": [
          {
            "enum": [
              "processing",
              "ready",
              "unsupported",
              "failed"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Preview Status"
      },
      "public_package_message": {
        "default": "",
        "title": "Public Package Message",
        "type": "string"
      },
      "public_package_ready": {
        "default": false,
        "title": "Public Package Ready",
        "type": "boolean"
      },
      "public_package_status": {
        "default": "processing",
        "enum": [
          "processing",
          "ready",
          "failed"
        ],
        "title": "Public Package Status",
        "type": "string"
      },
      "review_note": {
        "title": "Review Note",
        "type": "string"
      },
      "review_status": {
        "title": "Review Status",
        "type": "string"
      },
      "source_kind": {
        "default": "",
        "title": "Source Kind",
        "type": "string"
      },
      "source_song": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/AdminSongRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "track": {
        "default": "normal",
        "title": "Track",
        "type": "string"
      },
      "track_duration_seconds": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track Duration Seconds"
      },
      "user": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/UserRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "validation": {
        "additionalProperties": {
          "type": "boolean"
        },
        "title": "Validation",
        "type": "object"
      },
      "video_message": {
        "default": "",
        "title": "Video Message",
        "type": "string"
      },
      "video_status": {
        "default": "none",
        "enum": [
          "none",
          "processing",
          "ready",
          "failed"
        ],
        "title": "Video Status",
        "type": "string"
      }
    },
    "required": [
      "id",
      "file_name",
      "file_size",
      "review_status",
      "review_note",
      "created_at"
    ],
    "title": "AdminStoredFileRead",
    "type": "object"
  },
  "AdminSubmissionProcessingJobRead": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "title": "File Size",
        "type": "integer"
      },
      "id": {
        "title": "Id",
        "type": "string"
      },
      "intent_id": {
        "anyOf": [
          {
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Intent Id"
      },
      "message": {
        "default": "",
        "title": "Message",
        "type": "string"
      },
      "replace_submission_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Replace Submission Id"
      },
      "source_song_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Source Song Id"
      },
      "stage": {
        "enum": [
          "uploaded",
          "validating",
          "accepted",
          "preview_core",
          "public_package",
          "video",
          "cleanup",
          "complete"
        ],
        "title": "Stage",
        "type": "string"
      },
      "status": {
        "enum": [
          "queued",
          "processing",
          "completed",
          "failed",
          "cancelled"
        ],
        "title": "Status",
        "type": "string"
      },
      "submission": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/AdminStoredFileRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "updated_at": {
        "format": "date-time",
        "title": "Updated At",
        "type": "string"
      }
    },
    "required": [
      "id",
      "status",
      "stage",
      "file_name",
      "file_size",
      "created_at",
      "updated_at"
    ],
    "title": "AdminSubmissionProcessingJobRead",
    "type": "object"
  },
  "AdminSubmissionUploadIntentCreate": {
    "properties": {
      "content_type": {
        "maxLength": 100,
        "minLength": 1,
        "title": "Content Type",
        "type": "string"
      },
      "file_name": {
        "maxLength": 255,
        "minLength": 1,
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "exclusiveMinimum": 0.0,
        "title": "File Size",
        "type": "integer"
      },
      "track": {
        "anyOf": [
          {
            "enum": [
              "normal",
              "j",
              "exhibition"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track"
      }
    },
    "required": [
      "file_name",
      "file_size",
      "content_type"
    ],
    "title": "AdminSubmissionUploadIntentCreate",
    "type": "object"
  },
  "AdminUserUpdate": {
    "properties": {
      "display_name": {
        "default": "",
        "title": "Display Name",
        "type": "string"
      },
      "identity": {
        "enum": [
          "participant",
          "audience",
          "guest"
        ],
        "title": "Identity",
        "type": "string"
      },
      "is_active": {
        "default": true,
        "title": "Is Active",
        "type": "boolean"
      },
      "roles": {
        "items": {
          "type": "string"
        },
        "title": "Roles",
        "type": "array"
      }
    },
    "required": [
      "identity",
      "roles"
    ],
    "title": "AdminUserUpdate",
    "type": "object"
  },
  "ArchiveEditionRead": {
    "properties": {
      "chart_count": {
        "title": "Chart Count",
        "type": "integer"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "name": {
        "title": "Name",
        "type": "string"
      },
      "slug": {
        "title": "Slug",
        "type": "string"
      }
    },
    "required": [
      "id",
      "name",
      "slug",
      "chart_count"
    ],
    "title": "ArchiveEditionRead",
    "type": "object"
  },
  "ArchiveGuessChartRead": {
    "properties": {
      "author": {
        "title": "Author",
        "type": "string"
      },
      "can_download": {
        "default": true,
        "title": "Can Download",
        "type": "boolean"
      },
      "can_preview": {
        "default": false,
        "title": "Can Preview",
        "type": "boolean"
      },
      "cover_path": {
        "title": "Cover Path",
        "type": "string"
      },
      "cover_thumb_path": {
        "default": "",
        "title": "Cover Thumb Path",
        "type": "string"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "designer": {
        "title": "Designer",
        "type": "string"
      },
      "event_id": {
        "title": "Event Id",
        "type": "integer"
      },
      "event_name": {
        "title": "Event Name",
        "type": "string"
      },
      "funny_votes": {
        "default": 0,
        "title": "Funny Votes",
        "type": "integer"
      },
      "guess_group_key": {
        "title": "Guess Group Key",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "is_long_track": {
        "default": false,
        "title": "Is Long Track",
        "type": "boolean"
      },
      "is_self_selected": {
        "title": "Is Self Selected",
        "type": "boolean"
      },
      "lane": {
        "title": "Lane",
        "type": "string"
      },
      "level": {
        "title": "Level",
        "type": "string"
      },
      "love_vote_bucket": {
        "enum": [
          "below_14",
          "at_least_14"
        ],
        "title": "Love Vote Bucket",
        "type": "string"
      },
      "love_votes": {
        "default": 0,
        "title": "Love Votes",
        "type": "integer"
      },
      "my_votes": {
        "items": {
          "type": "string"
        },
        "title": "My Votes",
        "type": "array"
      },
      "plays": {
        "title": "Plays",
        "type": "integer"
      },
      "source_level_slot": {
        "title": "Source Level Slot",
        "type": "string"
      },
      "source_submission_type": {
        "title": "Source Submission Type",
        "type": "string"
      },
      "submitter_label": {
        "default": "未知提交者",
        "title": "Submitter Label",
        "type": "string"
      },
      "submitter_user_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Submitter User Id"
      },
      "title": {
        "title": "Title",
        "type": "string"
      },
      "track_duration_seconds": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track Duration Seconds"
      }
    },
    "required": [
      "id",
      "event_id",
      "event_name",
      "title",
      "author",
      "designer",
      "level",
      "lane",
      "guess_group_key",
      "source_submission_type",
      "source_level_slot",
      "cover_path",
      "is_self_selected",
      "plays",
      "created_at",
      "love_vote_bucket"
    ],
    "title": "ArchiveGuessChartRead",
    "type": "object"
  },
  "AuthResponse": {
    "properties": {
      "user": {
        "$ref": "#/components/schemas/UserRead"
      }
    },
    "required": [
      "user"
    ],
    "title": "AuthResponse",
    "type": "object"
  },
  "AuthorCandidateInput": {
    "properties": {
      "display_id": {
        "default": "",
        "maxLength": 64,
        "title": "Display Id",
        "type": "string"
      },
      "user_id": {
        "title": "User Id",
        "type": "integer"
      }
    },
    "required": [
      "user_id"
    ],
    "title": "AuthorCandidateInput",
    "type": "object"
  },
  "AuthorCandidatesUpdate": {
    "properties": {
      "rows": {
        "items": {
          "$ref": "#/components/schemas/AuthorCandidateInput"
        },
        "title": "Rows",
        "type": "array"
      }
    },
    "required": [
      "rows"
    ],
    "title": "AuthorCandidatesUpdate",
    "type": "object"
  },
  "AuthorGuessRequest": {
    "properties": {
      "guessed_user_id": {
        "title": "Guessed User Id",
        "type": "integer"
      }
    },
    "required": [
      "guessed_user_id"
    ],
    "title": "AuthorGuessRequest",
    "type": "object"
  },
  "BackgroundAssetRead": {
    "properties": {
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "url": {
        "title": "Url",
        "type": "string"
      }
    },
    "required": [
      "file_name",
      "url"
    ],
    "title": "BackgroundAssetRead",
    "type": "object"
  },
  "BanAliasCreate": {
    "properties": {
      "artist": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Artist",
        "type": "string"
      },
      "entry_id": {
        "title": "Entry Id",
        "type": "integer"
      },
      "title": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Title",
        "type": "string"
      }
    },
    "required": [
      "entry_id",
      "title",
      "artist"
    ],
    "title": "BanAliasCreate",
    "type": "object"
  },
  "BanCheckRequest": {
    "properties": {
      "artist": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Artist",
        "type": "string"
      },
      "title": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Title",
        "type": "string"
      }
    },
    "required": [
      "title",
      "artist"
    ],
    "title": "BanCheckRequest",
    "type": "object"
  },
  "BanCheckResponse": {
    "properties": {
      "import_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Import Id"
      },
      "matches": {
        "items": {
          "$ref": "#/components/schemas/BanMatchRead"
        },
        "title": "Matches",
        "type": "array"
      },
      "status": {
        "title": "Status",
        "type": "string"
      }
    },
    "required": [
      "status"
    ],
    "title": "BanCheckResponse",
    "type": "object"
  },
  "BanEntryRead": {
    "properties": {
      "artist": {
        "title": "Artist",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "note": {
        "default": "",
        "title": "Note",
        "type": "string"
      },
      "round": {
        "title": "Round",
        "type": "string"
      },
      "title": {
        "title": "Title",
        "type": "string"
      }
    },
    "required": [
      "id",
      "round",
      "title",
      "artist"
    ],
    "title": "BanEntryRead",
    "type": "object"
  },
  "BanImportPreview": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "entries": {
        "items": {
          "$ref": "#/components/schemas/BanEntryRead"
        },
        "title": "Entries",
        "type": "array"
      },
      "entry_count": {
        "title": "Entry Count",
        "type": "integer"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_sha256": {
        "title": "File Sha256",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "issue_count": {
        "title": "Issue Count",
        "type": "integer"
      },
      "issues": {
        "items": {
          "type": "string"
        },
        "title": "Issues",
        "type": "array"
      },
      "published_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Published At"
      },
      "status": {
        "title": "Status",
        "type": "string"
      },
      "uploaded_by_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Uploaded By Id"
      }
    },
    "required": [
      "id",
      "file_name",
      "file_sha256",
      "status",
      "entry_count",
      "issue_count",
      "created_at"
    ],
    "title": "BanImportPreview",
    "type": "object"
  },
  "BanImportRead": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "entry_count": {
        "title": "Entry Count",
        "type": "integer"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_sha256": {
        "title": "File Sha256",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "issue_count": {
        "title": "Issue Count",
        "type": "integer"
      },
      "published_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Published At"
      },
      "status": {
        "title": "Status",
        "type": "string"
      },
      "uploaded_by_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Uploaded By Id"
      }
    },
    "required": [
      "id",
      "file_name",
      "file_sha256",
      "status",
      "entry_count",
      "issue_count",
      "created_at"
    ],
    "title": "BanImportRead",
    "type": "object"
  },
  "BanMatchRead": {
    "properties": {
      "artist": {
        "title": "Artist",
        "type": "string"
      },
      "entry_id": {
        "title": "Entry Id",
        "type": "integer"
      },
      "match_type": {
        "title": "Match Type",
        "type": "string"
      },
      "note": {
        "default": "",
        "title": "Note",
        "type": "string"
      },
      "reason": {
        "title": "Reason",
        "type": "string"
      },
      "round": {
        "title": "Round",
        "type": "string"
      },
      "score": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "null"
          }
        ],
        "title": "Score"
      },
      "title": {
        "title": "Title",
        "type": "string"
      }
    },
    "required": [
      "entry_id",
      "title",
      "artist",
      "round",
      "match_type",
      "reason"
    ],
    "title": "BanMatchRead",
    "type": "object"
  },
  "BanSearchResponse": {
    "properties": {
      "import_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Import Id"
      },
      "items": {
        "items": {
          "$ref": "#/components/schemas/BanMatchRead"
        },
        "title": "Items",
        "type": "array"
      }
    },
    "title": "BanSearchResponse",
    "type": "object"
  },
  "BatchDeleteRequest": {
    "properties": {
      "ids": {
        "items": {
          "type": "integer"
        },
        "maxItems": 500,
        "minItems": 1,
        "title": "Ids",
        "type": "array"
      }
    },
    "required": [
      "ids"
    ],
    "title": "BatchDeleteRequest",
    "type": "object"
  },
  "BatchDeleteResponse": {
    "properties": {
      "deleted": {
        "title": "Deleted",
        "type": "integer"
      },
      "message": {
        "title": "Message",
        "type": "string"
      }
    },
    "required": [
      "deleted",
      "message"
    ],
    "title": "BatchDeleteResponse",
    "type": "object"
  },
  "Body_admin_import_charts_api_v1_admin_guess_game_charts_import_post": {
    "properties": {
      "file": {
        "contentMediaType": "application/octet-stream",
        "title": "File",
        "type": "string"
      }
    },
    "required": [
      "file"
    ],
    "title": "Body_admin_import_charts_api_v1_admin_guess_game_charts_import_post",
    "type": "object"
  },
  "Body_admin_replace_submission_api_v1_admin_submissions__submission_id__replace_post": {
    "properties": {
      "file": {
        "contentMediaType": "application/octet-stream",
        "title": "File",
        "type": "string"
      },
      "track": {
        "anyOf": [
          {
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track"
      }
    },
    "required": [
      "file"
    ],
    "title": "Body_admin_replace_submission_api_v1_admin_submissions__submission_id__replace_post",
    "type": "object"
  },
  "Body_import_banlist_api_v1_admin_banlist_import_post": {
    "properties": {
      "file": {
        "contentMediaType": "application/octet-stream",
        "title": "File",
        "type": "string"
      }
    },
    "required": [
      "file"
    ],
    "title": "Body_import_banlist_api_v1_admin_banlist_import_post",
    "type": "object"
  },
  "Body_import_songs_api_v1_admin_song_pool_import_csv_post": {
    "properties": {
      "file": {
        "contentMediaType": "application/octet-stream",
        "title": "File",
        "type": "string"
      }
    },
    "required": [
      "file"
    ],
    "title": "Body_import_songs_api_v1_admin_song_pool_import_csv_post",
    "type": "object"
  },
  "Body_replace_submission_api_v1_submissions__submission_id__replace_post": {
    "properties": {
      "acknowledge_ban_warning": {
        "default": false,
        "title": "Acknowledge Ban Warning",
        "type": "boolean"
      },
      "file": {
        "contentMediaType": "application/octet-stream",
        "title": "File",
        "type": "string"
      },
      "track": {
        "anyOf": [
          {
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track"
      }
    },
    "required": [
      "file"
    ],
    "title": "Body_replace_submission_api_v1_submissions__submission_id__replace_post",
    "type": "object"
  },
  "Body_upload_submission_api_v1_submissions_post": {
    "properties": {
      "acknowledge_ban_warning": {
        "default": false,
        "title": "Acknowledge Ban Warning",
        "type": "boolean"
      },
      "file": {
        "contentMediaType": "application/octet-stream",
        "title": "File",
        "type": "string"
      },
      "song_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Song Id"
      },
      "track": {
        "default": "normal",
        "title": "Track",
        "type": "string"
      }
    },
    "required": [
      "file"
    ],
    "title": "Body_upload_submission_api_v1_submissions_post",
    "type": "object"
  },
  "BootstrapRead": {
    "properties": {
      "backgrounds": {
        "items": {
          "$ref": "#/components/schemas/BackgroundAssetRead"
        },
        "title": "Backgrounds",
        "type": "array"
      },
      "event": {
        "$ref": "#/components/schemas/EventRead"
      },
      "guess_availability": {
        "$ref": "#/components/schemas/GuessAvailabilityRead"
      },
      "phases": {
        "$ref": "#/components/schemas/EventPhasesRead"
      },
      "user": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/UserRead"
          },
          {
            "type": "null"
          }
        ]
      }
    },
    "required": [
      "event",
      "phases",
      "guess_availability"
    ],
    "title": "BootstrapRead",
    "type": "object"
  },
  "ChangePasswordRequest": {
    "properties": {
      "new_password": {
        "maxLength": 128,
        "minLength": 6,
        "title": "New Password",
        "type": "string"
      },
      "old_password": {
        "title": "Old Password",
        "type": "string"
      }
    },
    "required": [
      "old_password",
      "new_password"
    ],
    "title": "ChangePasswordRequest",
    "type": "object"
  },
  "CommentCreate": {
    "properties": {
      "content": {
        "maxLength": 500,
        "minLength": 1,
        "title": "Content",
        "type": "string"
      }
    },
    "required": [
      "content"
    ],
    "title": "CommentCreate",
    "type": "object"
  },
  "DownloadFile": {
    "properties": {
      "download_url": {
        "title": "Download Url",
        "type": "string"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "title": "File Size",
        "type": "integer"
      }
    },
    "required": [
      "download_url",
      "file_name",
      "file_size"
    ],
    "title": "DownloadFile",
    "type": "object"
  },
  "DownloadPreparation": {
    "properties": {
      "download_url": {
        "title": "Download Url",
        "type": "string"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "title": "File Size",
        "type": "integer"
      },
      "files": {
        "items": {
          "$ref": "#/components/schemas/DownloadFile"
        },
        "title": "Files",
        "type": "array"
      }
    },
    "required": [
      "download_url",
      "file_name",
      "file_size"
    ],
    "title": "DownloadPreparation",
    "type": "object"
  },
  "DrawAssignmentRead": {
    "properties": {
      "assigned_to": {
        "$ref": "#/components/schemas/PublicUserRead"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "draw_kind": {
        "default": "initial",
        "title": "Draw Kind",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "replaces_assignment_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Replaces Assignment Id"
      },
      "song": {
        "$ref": "#/components/schemas/SongRead"
      },
      "status": {
        "default": "active",
        "title": "Status",
        "type": "string"
      }
    },
    "required": [
      "id",
      "assigned_to",
      "song",
      "created_at"
    ],
    "title": "DrawAssignmentRead",
    "type": "object"
  },
  "EventPhaseRead": {
    "properties": {
      "ends_at": {
        "format": "date-time",
        "title": "Ends At",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "phase": {
        "enum": [
          "registration",
          "submission_1",
          "submission_2",
          "submission_buffer",
          "guess"
        ],
        "title": "Phase",
        "type": "string"
      },
      "starts_at": {
        "format": "date-time",
        "title": "Starts At",
        "type": "string"
      }
    },
    "required": [
      "phase",
      "starts_at",
      "ends_at",
      "id"
    ],
    "title": "EventPhaseRead",
    "type": "object"
  },
  "EventPhaseSnapshotRead": {
    "properties": {
      "created_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Created At"
      },
      "ends_at": {
        "format": "date-time",
        "title": "Ends At",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "migration_revision": {
        "title": "Migration Revision",
        "type": "string"
      },
      "original_phase": {
        "title": "Original Phase",
        "type": "string"
      },
      "source_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Source Id"
      },
      "starts_at": {
        "format": "date-time",
        "title": "Starts At",
        "type": "string"
      }
    },
    "required": [
      "id",
      "original_phase",
      "starts_at",
      "ends_at",
      "migration_revision"
    ],
    "title": "EventPhaseSnapshotRead",
    "type": "object"
  },
  "EventPhaseWrite": {
    "properties": {
      "ends_at": {
        "format": "date-time",
        "title": "Ends At",
        "type": "string"
      },
      "phase": {
        "enum": [
          "registration",
          "submission_1",
          "submission_2",
          "submission_buffer",
          "guess"
        ],
        "title": "Phase",
        "type": "string"
      },
      "starts_at": {
        "format": "date-time",
        "title": "Starts At",
        "type": "string"
      }
    },
    "required": [
      "phase",
      "starts_at",
      "ends_at"
    ],
    "title": "EventPhaseWrite",
    "type": "object"
  },
  "EventPhasesRead": {
    "properties": {
      "active_phase": {
        "anyOf": [
          {
            "enum": [
              "registration",
              "submission_1",
              "submission_2",
              "submission_buffer",
              "guess"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Active Phase"
      },
      "capabilities": {
        "$ref": "#/components/schemas/PhaseCapabilitiesRead"
      },
      "event_id": {
        "title": "Event Id",
        "type": "integer"
      },
      "manual_phase": {
        "anyOf": [
          {
            "enum": [
              "registration",
              "submission_1",
              "submission_2",
              "submission_buffer",
              "guess"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Manual Phase"
      },
      "next_transition_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Next Transition At"
      },
      "phase_mode": {
        "enum": [
          "auto",
          "manual"
        ],
        "title": "Phase Mode",
        "type": "string"
      },
      "phase_snapshots": {
        "items": {
          "$ref": "#/components/schemas/EventPhaseSnapshotRead"
        },
        "title": "Phase Snapshots",
        "type": "array"
      },
      "phases": {
        "items": {
          "$ref": "#/components/schemas/EventPhaseRead"
        },
        "title": "Phases",
        "type": "array"
      },
      "server_time": {
        "format": "date-time",
        "title": "Server Time",
        "type": "string"
      },
      "timezone": {
        "default": "Asia/Shanghai",
        "title": "Timezone",
        "type": "string"
      }
    },
    "required": [
      "event_id",
      "phase_mode",
      "server_time",
      "phases",
      "capabilities"
    ],
    "title": "EventPhasesRead",
    "type": "object"
  },
  "EventPhasesUpdate": {
    "properties": {
      "manual_phase": {
        "anyOf": [
          {
            "enum": [
              "registration",
              "submission_1",
              "submission_2",
              "submission_buffer",
              "guess"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Manual Phase"
      },
      "phase_mode": {
        "default": "auto",
        "enum": [
          "auto",
          "manual"
        ],
        "title": "Phase Mode",
        "type": "string"
      },
      "phases": {
        "items": {
          "$ref": "#/components/schemas/EventPhaseWrite"
        },
        "title": "Phases",
        "type": "array"
      }
    },
    "required": [
      "phases"
    ],
    "title": "EventPhasesUpdate",
    "type": "object"
  },
  "EventRead": {
    "properties": {
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "is_current": {
        "title": "Is Current",
        "type": "boolean"
      },
      "name": {
        "title": "Name",
        "type": "string"
      },
      "settings": {
        "$ref": "#/components/schemas/EventSettingsRead"
      },
      "slug": {
        "title": "Slug",
        "type": "string"
      }
    },
    "required": [
      "id",
      "name",
      "slug",
      "is_current",
      "settings"
    ],
    "title": "EventRead",
    "type": "object"
  },
  "EventRotateRequest": {
    "additionalProperties": false,
    "properties": {
      "confirmation": {
        "maxLength": 100,
        "minLength": 1,
        "title": "Confirmation",
        "type": "string"
      },
      "name": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Name",
        "type": "string"
      },
      "slug": {
        "maxLength": 120,
        "minLength": 1,
        "title": "Slug",
        "type": "string"
      }
    },
    "required": [
      "name",
      "slug",
      "confirmation"
    ],
    "title": "EventRotateRequest",
    "type": "object"
  },
  "EventRotateResponse": {
    "properties": {
      "archived_event": {
        "$ref": "#/components/schemas/EventRead"
      },
      "current_event": {
        "$ref": "#/components/schemas/EventRead"
      },
      "message": {
        "title": "Message",
        "type": "string"
      },
      "purged_public_packages": {
        "title": "Purged Public Packages",
        "type": "integer"
      }
    },
    "required": [
      "message",
      "archived_event",
      "current_event",
      "purged_public_packages"
    ],
    "title": "EventRotateResponse",
    "type": "object"
  },
  "EventSettingsRead": {
    "properties": {
      "announcement_text": {
        "title": "Announcement Text",
        "type": "string"
      },
      "audience_song_limit": {
        "title": "Audience Song Limit",
        "type": "integer"
      },
      "draw_songs_per_participant": {
        "title": "Draw Songs Per Participant",
        "type": "integer"
      },
      "funny_vote_limit": {
        "title": "Funny Vote Limit",
        "type": "integer"
      },
      "manual_phase": {
        "anyOf": [
          {
            "enum": [
              "registration",
              "submission_1",
              "submission_2",
              "submission_buffer",
              "guess"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Manual Phase"
      },
      "participant_song_limit": {
        "title": "Participant Song Limit",
        "type": "integer"
      },
      "phase_mode": {
        "default": "auto",
        "enum": [
          "auto",
          "manual"
        ],
        "title": "Phase Mode",
        "type": "string"
      },
      "true_love_vote_limit_at_least_14": {
        "title": "True Love Vote Limit At Least 14",
        "type": "integer"
      },
      "true_love_vote_limit_below_14": {
        "title": "True Love Vote Limit Below 14",
        "type": "integer"
      }
    },
    "required": [
      "participant_song_limit",
      "audience_song_limit",
      "draw_songs_per_participant",
      "true_love_vote_limit_below_14",
      "true_love_vote_limit_at_least_14",
      "funny_vote_limit",
      "announcement_text"
    ],
    "title": "EventSettingsRead",
    "type": "object"
  },
  "EventUpdate": {
    "additionalProperties": false,
    "properties": {
      "announcement_text": {
        "default": "",
        "title": "Announcement Text",
        "type": "string"
      },
      "audience_song_limit": {
        "maximum": 50.0,
        "minimum": 0.0,
        "title": "Audience Song Limit",
        "type": "integer"
      },
      "draw_songs_per_participant": {
        "maximum": 10.0,
        "minimum": 1.0,
        "title": "Draw Songs Per Participant",
        "type": "integer"
      },
      "funny_vote_limit": {
        "maximum": 50.0,
        "minimum": 0.0,
        "title": "Funny Vote Limit",
        "type": "integer"
      },
      "name": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Name",
        "type": "string"
      },
      "participant_song_limit": {
        "maximum": 50.0,
        "minimum": 0.0,
        "title": "Participant Song Limit",
        "type": "integer"
      },
      "true_love_vote_limit_at_least_14": {
        "maximum": 50.0,
        "minimum": 0.0,
        "title": "True Love Vote Limit At Least 14",
        "type": "integer"
      },
      "true_love_vote_limit_below_14": {
        "maximum": 50.0,
        "minimum": 0.0,
        "title": "True Love Vote Limit Below 14",
        "type": "integer"
      }
    },
    "required": [
      "name",
      "participant_song_limit",
      "audience_song_limit",
      "draw_songs_per_participant",
      "true_love_vote_limit_below_14",
      "true_love_vote_limit_at_least_14",
      "funny_vote_limit"
    ],
    "title": "EventUpdate",
    "type": "object"
  },
  "GuessAvailabilityRead": {
    "properties": {
      "available": {
        "title": "Available",
        "type": "boolean"
      }
    },
    "required": [
      "available"
    ],
    "title": "GuessAvailabilityRead",
    "type": "object"
  },
  "GuessChartCreate": {
    "properties": {
      "author": {
        "maxLength": 100,
        "minLength": 1,
        "title": "Author",
        "type": "string"
      },
      "designer": {
        "default": "",
        "maxLength": 200,
        "title": "Designer",
        "type": "string"
      },
      "guess_group_key": {
        "default": "",
        "title": "Guess Group Key",
        "type": "string"
      },
      "is_self_selected": {
        "default": false,
        "title": "Is Self Selected",
        "type": "boolean"
      },
      "lane": {
        "default": "normal",
        "title": "Lane",
        "type": "string"
      },
      "level": {
        "maxLength": 20,
        "minLength": 1,
        "title": "Level",
        "type": "string"
      },
      "love_vote_bucket_override": {
        "anyOf": [
          {
            "enum": [
              "below_14",
              "at_least_14"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Love Vote Bucket Override"
      },
      "title": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Title",
        "type": "string"
      }
    },
    "required": [
      "title",
      "author",
      "level"
    ],
    "title": "GuessChartCreate",
    "type": "object"
  },
  "GuessCommentRead": {
    "properties": {
      "content": {
        "title": "Content",
        "type": "string"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "user": {
        "$ref": "#/components/schemas/PublicUserRead"
      }
    },
    "required": [
      "id",
      "content",
      "user",
      "created_at"
    ],
    "title": "GuessCommentRead",
    "type": "object"
  },
  "HTTPValidationError": {
    "properties": {
      "detail": {
        "items": {
          "$ref": "#/components/schemas/ValidationError"
        },
        "title": "Detail",
        "type": "array"
      }
    },
    "title": "HTTPValidationError",
    "type": "object"
  },
  "LoginRequest": {
    "properties": {
      "password": {
        "title": "Password",
        "type": "string"
      },
      "user_code": {
        "title": "User Code",
        "type": "string"
      }
    },
    "required": [
      "user_code",
      "password"
    ],
    "title": "LoginRequest",
    "type": "object"
  },
  "LoveVoteQuotaBucketRead": {
    "properties": {
      "limit": {
        "title": "Limit",
        "type": "integer"
      },
      "remaining": {
        "title": "Remaining",
        "type": "integer"
      },
      "used": {
        "title": "Used",
        "type": "integer"
      }
    },
    "required": [
      "used",
      "limit",
      "remaining"
    ],
    "title": "LoveVoteQuotaBucketRead",
    "type": "object"
  },
  "LoveVoteQuotaRead": {
    "properties": {
      "at_least_14": {
        "$ref": "#/components/schemas/LoveVoteQuotaBucketRead"
      },
      "below_14": {
        "$ref": "#/components/schemas/LoveVoteQuotaBucketRead"
      }
    },
    "required": [
      "below_14",
      "at_least_14"
    ],
    "title": "LoveVoteQuotaRead",
    "type": "object"
  },
  "PaginatedStoredFilesRead": {
    "properties": {
      "items": {
        "items": {
          "$ref": "#/components/schemas/AdminStoredFileRead"
        },
        "title": "Items",
        "type": "array"
      },
      "limit": {
        "title": "Limit",
        "type": "integer"
      },
      "offset": {
        "title": "Offset",
        "type": "integer"
      },
      "total": {
        "title": "Total",
        "type": "integer"
      }
    },
    "required": [
      "items",
      "total",
      "limit",
      "offset"
    ],
    "title": "PaginatedStoredFilesRead",
    "type": "object"
  },
  "PhaseCapabilitiesRead": {
    "properties": {
      "author_guess": {
        "default": false,
        "title": "Author Guess",
        "type": "boolean"
      },
      "normal_submission_public": {
        "default": false,
        "title": "Normal Submission Public",
        "type": "boolean"
      },
      "quality_vote": {
        "default": false,
        "title": "Quality Vote",
        "type": "boolean"
      },
      "song_pool_edit": {
        "default": false,
        "title": "Song Pool Edit",
        "type": "boolean"
      },
      "submission": {
        "default": false,
        "title": "Submission",
        "type": "boolean"
      },
      "swap": {
        "default": false,
        "title": "Swap",
        "type": "boolean"
      }
    },
    "title": "PhaseCapabilitiesRead",
    "type": "object"
  },
  "PreviewAssetsRead": {
    "properties": {
      "background_url": {
        "title": "Background Url",
        "type": "string"
      },
      "maidata_url": {
        "title": "Maidata Url",
        "type": "string"
      },
      "track_url": {
        "title": "Track Url",
        "type": "string"
      },
      "video_url": {
        "anyOf": [
          {
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Video Url"
      }
    },
    "required": [
      "maidata_url",
      "track_url",
      "background_url"
    ],
    "title": "PreviewAssetsRead",
    "type": "object"
  },
  "PreviewLevelRead": {
    "properties": {
      "difficulty_index": {
        "maximum": 6.0,
        "minimum": 0.0,
        "title": "Difficulty Index",
        "type": "integer"
      },
      "level": {
        "title": "Level",
        "type": "string"
      },
      "slot": {
        "maximum": 7.0,
        "minimum": 1.0,
        "title": "Slot",
        "type": "integer"
      }
    },
    "required": [
      "slot",
      "difficulty_index",
      "level"
    ],
    "title": "PreviewLevelRead",
    "type": "object"
  },
  "PreviewManifestRead": {
    "properties": {
      "assets": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/PreviewAssetsRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "expires_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Expires At"
      },
      "levels": {
        "items": {
          "$ref": "#/components/schemas/PreviewLevelRead"
        },
        "title": "Levels",
        "type": "array"
      },
      "message": {
        "title": "Message",
        "type": "string"
      },
      "player_origin": {
        "default": "",
        "title": "Player Origin",
        "type": "string"
      },
      "player_url": {
        "default": "",
        "title": "Player Url",
        "type": "string"
      },
      "renderer_url": {
        "default": "",
        "title": "Renderer Url",
        "type": "string"
      },
      "selected_level_slot": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Selected Level Slot"
      },
      "source_version": {
        "title": "Source Version",
        "type": "string"
      },
      "status": {
        "enum": [
          "ready",
          "processing",
          "unsupported",
          "failed"
        ],
        "title": "Status",
        "type": "string"
      }
    },
    "required": [
      "status",
      "message",
      "source_version"
    ],
    "title": "PreviewManifestRead",
    "type": "object"
  },
  "PublicGuessChartRead": {
    "properties": {
      "author": {
        "title": "Author",
        "type": "string"
      },
      "can_author_guess": {
        "default": false,
        "title": "Can Author Guess",
        "type": "boolean"
      },
      "can_comment": {
        "default": false,
        "title": "Can Comment",
        "type": "boolean"
      },
      "can_download": {
        "default": true,
        "title": "Can Download",
        "type": "boolean"
      },
      "can_preview": {
        "default": false,
        "title": "Can Preview",
        "type": "boolean"
      },
      "can_vote": {
        "default": false,
        "title": "Can Vote",
        "type": "boolean"
      },
      "cover_path": {
        "title": "Cover Path",
        "type": "string"
      },
      "cover_thumb_path": {
        "default": "",
        "title": "Cover Thumb Path",
        "type": "string"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "designer": {
        "title": "Designer",
        "type": "string"
      },
      "designer_guess_group": {
        "title": "Designer Guess Group",
        "type": "string"
      },
      "funny_votes": {
        "default": 0,
        "title": "Funny Votes",
        "type": "integer"
      },
      "guess_group_key": {
        "title": "Guess Group Key",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "is_long_track": {
        "default": false,
        "title": "Is Long Track",
        "type": "boolean"
      },
      "is_self_selected": {
        "title": "Is Self Selected",
        "type": "boolean"
      },
      "lane": {
        "title": "Lane",
        "type": "string"
      },
      "level": {
        "title": "Level",
        "type": "string"
      },
      "love_vote_bucket": {
        "enum": [
          "below_14",
          "at_least_14"
        ],
        "title": "Love Vote Bucket",
        "type": "string"
      },
      "love_votes": {
        "default": 0,
        "title": "Love Votes",
        "type": "integer"
      },
      "my_votes": {
        "items": {
          "type": "string"
        },
        "title": "My Votes",
        "type": "array"
      },
      "plays": {
        "title": "Plays",
        "type": "integer"
      },
      "source_level_slot": {
        "title": "Source Level Slot",
        "type": "string"
      },
      "source_submission_type": {
        "title": "Source Submission Type",
        "type": "string"
      },
      "title": {
        "title": "Title",
        "type": "string"
      },
      "track_duration_seconds": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track Duration Seconds"
      }
    },
    "required": [
      "id",
      "title",
      "author",
      "designer",
      "level",
      "lane",
      "guess_group_key",
      "designer_guess_group",
      "source_submission_type",
      "source_level_slot",
      "cover_path",
      "is_self_selected",
      "plays",
      "created_at",
      "love_vote_bucket"
    ],
    "title": "PublicGuessChartRead",
    "type": "object"
  },
  "PublicUserRead": {
    "description": "Identity exposed by public song, draw, submission, and comment payloads.",
    "properties": {
      "display_name": {
        "default": "",
        "title": "Display Name",
        "type": "string"
      }
    },
    "title": "PublicUserRead",
    "type": "object"
  },
  "RegisterRequest": {
    "properties": {
      "identity": {
        "default": "audience",
        "title": "Identity",
        "type": "string"
      },
      "password": {
        "maxLength": 128,
        "minLength": 6,
        "title": "Password",
        "type": "string"
      },
      "qq_id": {
        "maxLength": 32,
        "minLength": 1,
        "title": "Qq Id",
        "type": "string"
      },
      "user_code": {
        "maxLength": 64,
        "minLength": 2,
        "title": "User Code",
        "type": "string"
      }
    },
    "required": [
      "user_code",
      "qq_id",
      "password"
    ],
    "title": "RegisterRequest",
    "type": "object"
  },
  "ResetPasswordRequest": {
    "properties": {
      "new_password": {
        "maxLength": 128,
        "minLength": 6,
        "title": "New Password",
        "type": "string"
      },
      "user_id": {
        "title": "User Id",
        "type": "integer"
      }
    },
    "required": [
      "user_id",
      "new_password"
    ],
    "title": "ResetPasswordRequest",
    "type": "object"
  },
  "SongCreate": {
    "properties": {
      "acknowledge_ban_warning": {
        "default": false,
        "title": "Acknowledge Ban Warning",
        "type": "boolean"
      },
      "artist": {
        "maxLength": 100,
        "minLength": 1,
        "title": "Artist",
        "type": "string"
      },
      "remark": {
        "default": "",
        "maxLength": 500,
        "title": "Remark",
        "type": "string"
      },
      "song_name": {
        "maxLength": 200,
        "minLength": 1,
        "title": "Song Name",
        "type": "string"
      },
      "song_type": {
        "default": "A",
        "maxLength": 1,
        "title": "Song Type",
        "type": "string"
      }
    },
    "required": [
      "song_name",
      "artist"
    ],
    "title": "SongCreate",
    "type": "object"
  },
  "SongRead": {
    "properties": {
      "artist": {
        "title": "Artist",
        "type": "string"
      },
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "remark": {
        "title": "Remark",
        "type": "string"
      },
      "song_name": {
        "title": "Song Name",
        "type": "string"
      },
      "song_type": {
        "title": "Song Type",
        "type": "string"
      },
      "submitter": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/PublicUserRead"
          },
          {
            "type": "null"
          }
        ]
      }
    },
    "required": [
      "id",
      "song_name",
      "artist",
      "song_type",
      "remark",
      "created_at"
    ],
    "title": "SongRead",
    "type": "object"
  },
  "StoredFileRead": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "title": "File Size",
        "type": "integer"
      },
      "has_readme": {
        "anyOf": [
          {
            "type": "boolean"
          },
          {
            "type": "null"
          }
        ],
        "title": "Has Readme"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "is_long_track": {
        "default": false,
        "title": "Is Long Track",
        "type": "boolean"
      },
      "preview_message": {
        "default": "",
        "title": "Preview Message",
        "type": "string"
      },
      "preview_status": {
        "anyOf": [
          {
            "enum": [
              "processing",
              "ready",
              "unsupported",
              "failed"
            ],
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Preview Status"
      },
      "public_package_message": {
        "default": "",
        "title": "Public Package Message",
        "type": "string"
      },
      "public_package_ready": {
        "default": false,
        "title": "Public Package Ready",
        "type": "boolean"
      },
      "public_package_status": {
        "default": "processing",
        "enum": [
          "processing",
          "ready",
          "failed"
        ],
        "title": "Public Package Status",
        "type": "string"
      },
      "review_note": {
        "title": "Review Note",
        "type": "string"
      },
      "review_status": {
        "title": "Review Status",
        "type": "string"
      },
      "source_kind": {
        "default": "",
        "title": "Source Kind",
        "type": "string"
      },
      "source_song": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/SongRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "track": {
        "default": "normal",
        "title": "Track",
        "type": "string"
      },
      "track_duration_seconds": {
        "anyOf": [
          {
            "type": "number"
          },
          {
            "type": "null"
          }
        ],
        "title": "Track Duration Seconds"
      },
      "user": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/PublicUserRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "validation": {
        "additionalProperties": {
          "type": "boolean"
        },
        "title": "Validation",
        "type": "object"
      },
      "video_message": {
        "default": "",
        "title": "Video Message",
        "type": "string"
      },
      "video_status": {
        "default": "none",
        "enum": [
          "none",
          "processing",
          "ready",
          "failed"
        ],
        "title": "Video Status",
        "type": "string"
      }
    },
    "required": [
      "id",
      "file_name",
      "file_size",
      "review_status",
      "review_note",
      "created_at"
    ],
    "title": "StoredFileRead",
    "type": "object"
  },
  "SubmissionProcessingJobRead": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "file_name": {
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "title": "File Size",
        "type": "integer"
      },
      "id": {
        "title": "Id",
        "type": "string"
      },
      "intent_id": {
        "anyOf": [
          {
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Intent Id"
      },
      "message": {
        "default": "",
        "title": "Message",
        "type": "string"
      },
      "replace_submission_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Replace Submission Id"
      },
      "source_song_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Source Song Id"
      },
      "stage": {
        "enum": [
          "uploaded",
          "validating",
          "accepted",
          "preview_core",
          "public_package",
          "video",
          "cleanup",
          "complete"
        ],
        "title": "Stage",
        "type": "string"
      },
      "status": {
        "enum": [
          "queued",
          "processing",
          "completed",
          "failed",
          "cancelled"
        ],
        "title": "Status",
        "type": "string"
      },
      "submission": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/StoredFileRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "updated_at": {
        "format": "date-time",
        "title": "Updated At",
        "type": "string"
      }
    },
    "required": [
      "id",
      "status",
      "stage",
      "file_name",
      "file_size",
      "created_at",
      "updated_at"
    ],
    "title": "SubmissionProcessingJobRead",
    "type": "object"
  },
  "SubmissionTargetRead": {
    "properties": {
      "song": {
        "$ref": "#/components/schemas/SongRead"
      },
      "source_kind": {
        "title": "Source Kind",
        "type": "string"
      },
      "submission": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/StoredFileRead"
          },
          {
            "type": "null"
          }
        ]
      }
    },
    "required": [
      "song",
      "source_kind"
    ],
    "title": "SubmissionTargetRead",
    "type": "object"
  },
  "SubmissionTargetsResponse": {
    "properties": {
      "is_open": {
        "title": "Is Open",
        "type": "boolean"
      },
      "targets": {
        "items": {
          "$ref": "#/components/schemas/SubmissionTargetRead"
        },
        "title": "Targets",
        "type": "array"
      }
    },
    "required": [
      "is_open",
      "targets"
    ],
    "title": "SubmissionTargetsResponse",
    "type": "object"
  },
  "SubmissionTrackUpdate": {
    "properties": {
      "track": {
        "pattern": "^(normal|j|exhibition)$",
        "title": "Track",
        "type": "string"
      }
    },
    "required": [
      "track"
    ],
    "title": "SubmissionTrackUpdate",
    "type": "object"
  },
  "SubmissionUploadIntentCreate": {
    "properties": {
      "acknowledge_ban_warning": {
        "default": false,
        "title": "Acknowledge Ban Warning",
        "type": "boolean"
      },
      "content_type": {
        "maxLength": 100,
        "minLength": 1,
        "title": "Content Type",
        "type": "string"
      },
      "file_name": {
        "maxLength": 255,
        "minLength": 1,
        "title": "File Name",
        "type": "string"
      },
      "file_size": {
        "exclusiveMinimum": 0.0,
        "title": "File Size",
        "type": "integer"
      },
      "song_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Song Id"
      },
      "submission_id": {
        "anyOf": [
          {
            "type": "integer"
          },
          {
            "type": "null"
          }
        ],
        "title": "Submission Id"
      },
      "track": {
        "default": "normal",
        "enum": [
          "normal",
          "j",
          "exhibition"
        ],
        "title": "Track",
        "type": "string"
      }
    },
    "required": [
      "file_name",
      "file_size",
      "content_type"
    ],
    "title": "SubmissionUploadIntentCreate",
    "type": "object"
  },
  "SubmissionUploadIntentRead": {
    "properties": {
      "expires_at": {
        "format": "date-time",
        "title": "Expires At",
        "type": "string"
      },
      "headers": {
        "additionalProperties": {
          "type": "string"
        },
        "title": "Headers",
        "type": "object"
      },
      "id": {
        "title": "Id",
        "type": "string"
      },
      "method": {
        "const": "PUT",
        "default": "PUT",
        "title": "Method",
        "type": "string"
      },
      "upload_url": {
        "title": "Upload Url",
        "type": "string"
      }
    },
    "required": [
      "id",
      "upload_url",
      "headers",
      "expires_at"
    ],
    "title": "SubmissionUploadIntentRead",
    "type": "object"
  },
  "SwapSelectionUpdate": {
    "properties": {
      "assignment_ids": {
        "items": {
          "type": "integer"
        },
        "minItems": 1,
        "title": "Assignment Ids",
        "type": "array"
      },
      "mode": {
        "default": "return_and_draw",
        "enum": [
          "return_and_draw",
          "return_only"
        ],
        "title": "Mode",
        "type": "string"
      }
    },
    "required": [
      "assignment_ids"
    ],
    "title": "SwapSelectionUpdate",
    "type": "object"
  },
  "UpdateProfileRequest": {
    "properties": {
      "display_name": {
        "title": "Display Name",
        "type": "string"
      },
      "identity": {
        "enum": [
          "participant",
          "audience",
          "guest"
        ],
        "title": "Identity",
        "type": "string"
      }
    },
    "required": [
      "display_name",
      "identity"
    ],
    "title": "UpdateProfileRequest",
    "type": "object"
  },
  "UserRead": {
    "properties": {
      "display_name": {
        "default": "",
        "title": "Display Name",
        "type": "string"
      },
      "id": {
        "title": "Id",
        "type": "integer"
      },
      "identity": {
        "title": "Identity",
        "type": "string"
      },
      "is_active": {
        "default": true,
        "title": "Is Active",
        "type": "boolean"
      },
      "is_admin": {
        "default": false,
        "title": "Is Admin",
        "type": "boolean"
      },
      "is_owner": {
        "default": false,
        "title": "Is Owner",
        "type": "boolean"
      },
      "is_pool_editor": {
        "default": false,
        "title": "Is Pool Editor",
        "type": "boolean"
      },
      "qq_id": {
        "title": "Qq Id",
        "type": "string"
      },
      "roles": {
        "default": [],
        "items": {
          "type": "string"
        },
        "title": "Roles",
        "type": "array"
      },
      "user_code": {
        "title": "User Code",
        "type": "string"
      }
    },
    "required": [
      "id",
      "user_code",
      "qq_id",
      "identity"
    ],
    "title": "UserRead",
    "type": "object"
  },
  "ValidationError": {
    "properties": {
      "ctx": {
        "title": "Context",
        "type": "object"
      },
      "input": {
        "title": "Input"
      },
      "loc": {
        "items": {
          "anyOf": [
            {
              "type": "string"
            },
            {
              "type": "integer"
            }
          ]
        },
        "title": "Location",
        "type": "array"
      },
      "msg": {
        "title": "Message",
        "type": "string"
      },
      "type": {
        "title": "Error Type",
        "type": "string"
      }
    },
    "required": [
      "loc",
      "msg",
      "type"
    ],
    "title": "ValidationError",
    "type": "object"
  },
  "VoteRequest": {
    "properties": {
      "chart_id": {
        "title": "Chart Id",
        "type": "integer"
      },
      "vote_type": {
        "title": "Vote Type",
        "type": "string"
      }
    },
    "required": [
      "chart_id",
      "vote_type"
    ],
    "title": "VoteRequest",
    "type": "object"
  },
  "WebhookCredentialsRead": {
    "properties": {
      "integration_id": {
        "title": "Integration Id",
        "type": "string"
      },
      "integration_token": {
        "title": "Integration Token",
        "type": "string"
      },
      "webhook_secret": {
        "title": "Webhook Secret",
        "type": "string"
      }
    },
    "required": [
      "integration_id",
      "integration_token",
      "webhook_secret"
    ],
    "title": "WebhookCredentialsRead",
    "type": "object"
  },
  "WebhookEndpointRead": {
    "properties": {
      "activated_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Activated At"
      },
      "callback_url": {
        "title": "Callback Url",
        "type": "string"
      },
      "consecutive_failures": {
        "default": 0,
        "title": "Consecutive Failures",
        "type": "integer"
      },
      "events": {
        "items": {
          "enum": [
            "chart.published",
            "chart.updated"
          ],
          "type": "string"
        },
        "title": "Events",
        "type": "array"
      },
      "id": {
        "title": "Id",
        "type": "string"
      },
      "last_error": {
        "default": "",
        "title": "Last Error",
        "type": "string"
      },
      "last_failure_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Last Failure At"
      },
      "last_success_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Last Success At"
      },
      "schema_version": {
        "title": "Schema Version",
        "type": "integer"
      },
      "status": {
        "title": "Status",
        "type": "string"
      },
      "verified_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Verified At"
      }
    },
    "required": [
      "id",
      "callback_url",
      "events",
      "schema_version",
      "status"
    ],
    "title": "WebhookEndpointRead",
    "type": "object"
  },
  "WebhookEndpointWrite": {
    "properties": {
      "callback_url": {
        "maxLength": 1000,
        "minLength": 1,
        "title": "Callback Url",
        "type": "string"
      },
      "events": {
        "items": {
          "enum": [
            "chart.published",
            "chart.updated"
          ],
          "type": "string"
        },
        "maxItems": 2,
        "minItems": 1,
        "title": "Events",
        "type": "array"
      },
      "schema_version": {
        "const": 1,
        "default": 1,
        "title": "Schema Version",
        "type": "integer"
      }
    },
    "required": [
      "callback_url",
      "events"
    ],
    "title": "WebhookEndpointWrite",
    "type": "object"
  },
  "WebhookIntegrationCreate": {
    "properties": {
      "name": {
        "maxLength": 120,
        "minLength": 1,
        "title": "Name",
        "type": "string"
      }
    },
    "required": [
      "name"
    ],
    "title": "WebhookIntegrationCreate",
    "type": "object"
  },
  "WebhookIntegrationRead": {
    "properties": {
      "created_at": {
        "format": "date-time",
        "title": "Created At",
        "type": "string"
      },
      "endpoint": {
        "anyOf": [
          {
            "$ref": "#/components/schemas/WebhookEndpointRead"
          },
          {
            "type": "null"
          }
        ]
      },
      "failed_deliveries": {
        "default": 0,
        "title": "Failed Deliveries",
        "type": "integer"
      },
      "id": {
        "title": "Id",
        "type": "string"
      },
      "is_active": {
        "title": "Is Active",
        "type": "boolean"
      },
      "name": {
        "title": "Name",
        "type": "string"
      },
      "pending_deliveries": {
        "default": 0,
        "title": "Pending Deliveries",
        "type": "integer"
      },
      "revoked_at": {
        "anyOf": [
          {
            "format": "date-time",
            "type": "string"
          },
          {
            "type": "null"
          }
        ],
        "title": "Revoked At"
      },
      "token_prefix": {
        "title": "Token Prefix",
        "type": "string"
      }
    },
    "required": [
      "id",
      "name",
      "token_prefix",
      "is_active",
      "created_at"
    ],
    "title": "WebhookIntegrationRead",
    "type": "object"
  },
  "WebhookTestRead": {
    "properties": {
      "event_id": {
        "title": "Event Id",
        "type": "string"
      },
      "status": {
        "title": "Status",
        "type": "string"
      }
    },
    "required": [
      "event_id",
      "status"
    ],
    "title": "WebhookTestRead",
    "type": "object"
  }
};

export const componentSchemas: Record<string, Record<string, unknown>> = {
  ...baseSchemas,
  ...extraSchemas,
};
