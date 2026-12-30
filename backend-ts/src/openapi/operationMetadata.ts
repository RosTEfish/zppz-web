/** Operation metadata (responses, tags, summaries) for the Bun OpenAPI document. */
export type OperationMeta = {
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  requestContentType?: string;
  responses?: Record<string, { description?: string; content?: Record<string, { schema?: Record<string, unknown> }> }>;
};

export const operationMetadata: Record<string, OperationMeta> = {
  "GET /": {
    "summary": "Frontend Index",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/admin/banlist": {
    "summary": "List Ban Imports",
    "tags": [
      "admin-banlist"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/BanImportRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/banlist/aliases": {
    "summary": "Add Ban Alias",
    "tags": [
      "admin-banlist"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/banlist/import": {
    "summary": "Import Banlist",
    "tags": [
      "admin-banlist"
    ],
    "requestContentType": "multipart/form-data",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BanImportPreview"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/banlist/{import_id}/preview": {
    "summary": "Preview Banlist",
    "tags": [
      "admin-banlist"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BanImportPreview"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/banlist/{import_id}/publish": {
    "summary": "Publish Banlist",
    "tags": [
      "admin-banlist"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BanImportRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/draw": {
    "summary": "Admin Run Draw",
    "tags": [
      "admin-draw"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/AdminDrawAssignmentRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/draw/results": {
    "summary": "Admin Draw Results",
    "tags": [
      "admin-draw"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/AdminDrawAssignmentRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/draw/stats": {
    "summary": "Admin Draw Stats",
    "tags": [
      "admin-draw"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminDrawStatsRead"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/admin/event/phases": {
    "summary": "Admin Update Event Phases",
    "tags": [
      "admin-events"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/EventPhasesRead"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/admin/events/current": {
    "summary": "Admin Update Current Event",
    "tags": [
      "admin-events"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/EventRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/events/rotate": {
    "summary": "Admin Rotate Current Event",
    "tags": [
      "admin-events"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/EventRotateResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/guess-game/author-candidates": {
    "summary": "Admin Author Candidates",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "type": "array",
              "items": {
                "$ref": "#/components/schemas/AuthorCandidateAdmin"
              }
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/admin/guess-game/author-candidates": {
    "summary": "Admin Update Author Candidates",
    "tags": [
      "admin-guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/guess-game/charts": {
    "summary": "Admin Charts",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "type": "array",
              "items": {
                "$ref": "#/components/schemas/GuessChartRead"
              }
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/guess-game/charts/batch-delete": {
    "summary": "Admin Batch Delete Charts",
    "tags": [
      "admin-guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BatchDeleteResponse"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/guess-game/charts/import": {
    "summary": "Admin Import Charts",
    "tags": [
      "admin-guess-game"
    ],
    "requestContentType": "multipart/form-data",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "type": "object",
              "properties": {
                "archive_id": {
                  "type": "integer"
                },
                "charts": {
                  "type": "array",
                  "items": {
                    "$ref": "#/components/schemas/GuessChartRead"
                  }
                }
              },
              "required": [
                "archive_id",
                "charts"
              ]
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/admin/guess-game/charts/{chart_id}": {
    "summary": "Admin Delete Chart",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/admin/guess-game/charts/{chart_id}": {
    "summary": "Admin Update Chart",
    "tags": [
      "admin-guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessChartRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/guess-game/import-issues": {
    "summary": "Admin Import Issues",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "type": "array",
              "items": {
                "$ref": "#/components/schemas/GuessImportIssueRead"
              }
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/guess-game/parse-submissions": {
    "summary": "Admin Parse Submissions",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessImportSummary"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/guess-game/stats": {
    "summary": "Admin Stats",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessStats"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/guess-game/stats/details": {
    "summary": "Admin Stats Details",
    "tags": [
      "admin-guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessStatsDetails"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/metrics": {
    "summary": "Admin Metrics",
    "tags": [
      "admin"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "text/plain; version=0.0.4; charset=utf-8": {
            "schema": {
              "type": "string"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/reset": {
    "summary": "Reset Database",
    "tags": [
      "admin"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminResetResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/song-pool": {
    "summary": "Admin List Songs",
    "tags": [
      "admin-song-pool"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/AdminSongRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/song-pool/batch-delete": {
    "summary": "Admin Batch Delete Songs",
    "tags": [
      "admin-song-pool"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BatchDeleteResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/song-pool/export.csv": {
    "summary": "Export Songs",
    "tags": [
      "admin-song-pool"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "POST /api/v1/admin/song-pool/import.csv": {
    "summary": "Import Songs",
    "tags": [
      "admin-song-pool"
    ],
    "requestContentType": "multipart/form-data",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/admin/song-pool/{song_id}": {
    "summary": "Admin Delete Song",
    "tags": [
      "admin-song-pool"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/admin/song-pool/{song_id}": {
    "summary": "Admin Update Song",
    "tags": [
      "admin-song-pool"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminSongRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/stats": {
    "summary": "Admin Dashboard",
    "tags": [
      "admin"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions": {
    "summary": "Admin List Submissions",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/PaginatedStoredFilesRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/submissions/batch-delete": {
    "summary": "Admin Batch Delete Submissions",
    "tags": [
      "admin-submissions"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BatchDeleteResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions/download-metadata": {
    "summary": "Admin Download Metadata",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions/download.zip": {
    "summary": "Admin Download Zip",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions/processing-jobs": {
    "summary": "Admin Submission Processing Jobs",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/AdminSubmissionProcessingJobRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/admin/submissions/upload-intents/{intent_id}": {
    "summary": "Cancel Admin Submission Upload Intent",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "204": {
        "description": "Successful Response"
      }
    }
  },
  "POST /api/v1/admin/submissions/upload-intents/{intent_id}/complete": {
    "summary": "Complete Admin Submission Upload Intent",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminSubmissionProcessingJobRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions/upload-intents/{intent_id}/status": {
    "summary": "Admin Submission Upload Intent Status",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminSubmissionProcessingJobRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/admin/submissions/{submission_id}": {
    "summary": "Admin Delete Submission",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions/{submission_id}/download": {
    "summary": "Admin Download Submission",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/admin/submissions/{submission_id}/download-metadata": {
    "summary": "Admin Download Submission Metadata",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/submissions/{submission_id}/preview/rebuild": {
    "summary": "Rebuild Submission Preview",
    "tags": [
      "preview"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/PreviewManifestRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/submissions/{submission_id}/replace": {
    "summary": "Admin Replace Submission",
    "tags": [
      "admin-submissions"
    ],
    "deprecated": true,
    "requestContentType": "multipart/form-data",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminStoredFileRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/submissions/{submission_id}/resources/rebuild": {
    "summary": "Rebuild Submission Resources",
    "tags": [
      "admin-submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AdminSubmissionProcessingJobRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/submissions/{submission_id}/upload-intents": {
    "summary": "Create Admin Submission Upload Intent",
    "tags": [
      "admin-submissions"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SubmissionUploadIntentRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/swap/audit": {
    "summary": "Admin Swap Audit",
    "tags": [
      "admin-swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SwapAuditRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/swap/finalize": {
    "summary": "Legacy Finalize Swap",
    "tags": [
      "admin-swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "POST /api/v1/admin/swap/requests/{request_id}/reject": {
    "summary": "Legacy Reject Swap Request",
    "tags": [
      "admin-swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "POST /api/v1/admin/swap/validate": {
    "summary": "Legacy Validate Swap",
    "tags": [
      "admin-swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/admin/users": {
    "summary": "List Users",
    "tags": [
      "admin-users"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/UserRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/users/reset-password": {
    "summary": "Reset Password",
    "tags": [
      "admin-users"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/admin/users/{user_id}": {
    "summary": "Update User",
    "tags": [
      "admin-users"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/UserRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/admin/webhook-integrations": {
    "summary": "List Integrations",
    "tags": [
      "admin-webhook-integrations"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/WebhookIntegrationRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/webhook-integrations": {
    "summary": "Admin Create Integration",
    "tags": [
      "admin-webhook-integrations"
    ],
    "requestContentType": "application/json",
    "responses": {
      "201": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/WebhookCredentialsRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/admin/webhook-integrations/{integration_id}": {
    "summary": "Admin Revoke Integration",
    "tags": [
      "admin-webhook-integrations"
    ],
    "responses": {
      "204": {
        "description": "Successful Response"
      }
    }
  },
  "POST /api/v1/admin/webhook-integrations/{integration_id}/retry-failed": {
    "summary": "Admin Retry Failed",
    "tags": [
      "admin-webhook-integrations"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/webhook-integrations/{integration_id}/rotate-credentials": {
    "summary": "Admin Rotate Credentials",
    "tags": [
      "admin-webhook-integrations"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/WebhookCredentialsRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/admin/webhook-integrations/{integration_id}/test": {
    "summary": "Admin Test Integration",
    "tags": [
      "admin-webhook-integrations"
    ],
    "responses": {
      "202": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/WebhookTestRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/assets/backgrounds": {
    "summary": "Backgrounds",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "additionalProperties": true,
                "type": "object"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/assets/backgrounds/{file_name}": {
    "summary": "Background File",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/assets/banlist": {
    "summary": "Banlist",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/assets/banlist/download": {
    "summary": "Download Banlist",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/assets/guess-covers/{file_name}": {
    "summary": "Guess Cover",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/assets/rule": {
    "summary": "Rule Detail",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/assets/rule/download": {
    "summary": "Download Rule",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/assets/rule/view": {
    "summary": "View Rule",
    "tags": [
      "assets"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "POST /api/v1/auth/change-password": {
    "summary": "Change Password",
    "tags": [
      "auth"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/auth/login": {
    "summary": "Login",
    "tags": [
      "auth"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AuthResponse"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/auth/logout": {
    "summary": "Logout",
    "tags": [
      "auth"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/auth/me": {
    "summary": "Me",
    "tags": [
      "auth"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AuthResponse"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/auth/me": {
    "summary": "Update Me",
    "tags": [
      "auth"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AuthResponse"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/auth/register": {
    "summary": "Register",
    "tags": [
      "auth"
    ],
    "requestContentType": "application/json",
    "responses": {
      "201": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/AuthResponse"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/banlist/check": {
    "summary": "Check Ban",
    "tags": [
      "banlist"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BanCheckResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/banlist/search": {
    "summary": "Search Ban",
    "tags": [
      "banlist"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BanSearchResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/bootstrap": {
    "summary": "Bootstrap",
    "tags": [
      "bootstrap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/BootstrapRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/draw/me": {
    "summary": "Draw My Songs",
    "tags": [
      "draw"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/DrawAssignmentRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/draw/results": {
    "summary": "My Draw Results",
    "tags": [
      "draw"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/DrawAssignmentRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/event/phases": {
    "summary": "Event Phases",
    "tags": [
      "events"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/EventPhasesRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/events": {
    "summary": "Domain Events",
    "description": "Tail contest, draw, guess, swap, and submission-job changes.\n\nAnonymous clients receive public events (phase changes, guess state).\nA presented session that is missing or expired is rejected. Logged-in\nclients also receive authenticated events, and their own job events.\nAdmins receive every participant's job events.",
    "tags": [
      "realtime"
    ],
    "responses": {
      "200": {
        "description": "Server-Sent Events stream",
        "content": {
          "text/event-stream": {
            "schema": {
              "type": "string"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/events/current": {
    "summary": "Current Event",
    "tags": [
      "events"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/EventRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts": {
    "summary": "List Charts",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "type": "array",
              "items": {
                "$ref": "#/components/schemas/ArchiveChartRead"
              }
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/download-metadata": {
    "summary": "Download Charts Metadata",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/download.zip": {
    "summary": "Download Charts Zip",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/{chart_id}": {
    "summary": "Chart Detail",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/ArchiveChartRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/{chart_id}/cover": {
    "summary": "Chart Cover",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/{chart_id}/cover-thumb": {
    "summary": "Chart Cover Thumb",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/{chart_id}/download": {
    "summary": "Download Chart",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/{chart_id}/download-metadata": {
    "summary": "Download Chart Metadata",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/charts/{chart_id}/preview-manifest": {
    "summary": "Chart Preview Manifest",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/PreviewManifestRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-archive/editions": {
    "summary": "List Editions",
    "tags": [
      "guess-archive"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/ArchiveEditionRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/availability": {
    "summary": "Guess Availability",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessAvailabilityRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts": {
    "summary": "Charts",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "type": "array",
              "items": {
                "$ref": "#/components/schemas/GuessChartRead"
              }
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/download-metadata": {
    "summary": "Download Charts Metadata",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/download.zip": {
    "summary": "Download Charts Zip",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}": {
    "summary": "Chart Detail",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessChartRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/guess-game/charts/{chart_id}/author-guess": {
    "summary": "Delete Author Guess",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/author-guess": {
    "summary": "Author Guess State",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/guess-game/charts/{chart_id}/author-guess": {
    "summary": "Put Author Guess",
    "tags": [
      "guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/comments": {
    "summary": "Comments",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/GuessCommentRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/guess-game/charts/{chart_id}/comments": {
    "summary": "Create Comment",
    "tags": [
      "guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/GuessCommentRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/cover": {
    "summary": "Chart Cover",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/cover-thumb": {
    "summary": "Chart Cover Thumb",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "DELETE /api/v1/guess-game/charts/{chart_id}/designer-guess": {
    "summary": "Delete Author Guess",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/designer-guess": {
    "summary": "Author Guess State",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/guess-game/charts/{chart_id}/designer-guess": {
    "summary": "Put Author Guess",
    "tags": [
      "guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/download": {
    "summary": "Download Chart",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/download-metadata": {
    "summary": "Download Chart Metadata",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/charts/{chart_id}/preview-manifest": {
    "summary": "Guess Chart Preview Manifest",
    "tags": [
      "preview"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/PreviewManifestRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/designer-guesses": {
    "summary": "Designer Guess Overview",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DesignerGuessOverview"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/guess-game/vote": {
    "summary": "Unvote",
    "tags": [
      "guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/VoteMutationResponse"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/guess-game/vote": {
    "summary": "Vote",
    "tags": [
      "guess-game"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/VoteMutationResponse"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/guess-game/vote-quota": {
    "summary": "Vote Quota",
    "tags": [
      "guess-game"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/LoveVoteQuotaRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/integrations/webhook-assets/{asset_id}": {
    "summary": "Webhook Cover Asset",
    "tags": [
      "integrations"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "DELETE /api/v1/integrations/webhook-subscription": {
    "summary": "Delete Subscription",
    "tags": [
      "integrations"
    ],
    "responses": {
      "204": {
        "description": "Successful Response"
      }
    }
  },
  "GET /api/v1/integrations/webhook-subscription": {
    "summary": "Get Subscription",
    "tags": [
      "integrations"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/WebhookEndpointRead"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/integrations/webhook-subscription": {
    "summary": "Register Subscription",
    "tags": [
      "integrations"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/WebhookEndpointRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/integrations/webhook-subscription/test": {
    "summary": "Test Subscription",
    "tags": [
      "integrations"
    ],
    "responses": {
      "202": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/WebhookTestRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/preview-assets/{signed_token}": {
    "summary": "Local Preview Asset",
    "tags": [
      "preview"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/song-pool/me": {
    "summary": "My Songs",
    "tags": [
      "song-pool"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/SongRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/song-pool/me": {
    "summary": "Create Song",
    "tags": [
      "song-pool"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SongRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/song-pool/me/{song_id}": {
    "summary": "Delete My Song",
    "tags": [
      "song-pool"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/song-pool/me/{song_id}": {
    "summary": "Update My Song",
    "tags": [
      "song-pool"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SongRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/submissions": {
    "summary": "My Submissions",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/StoredFileRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/submissions": {
    "summary": "Upload Submission",
    "tags": [
      "submissions"
    ],
    "deprecated": true,
    "requestContentType": "multipart/form-data",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/StoredFileRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/submissions/j-track": {
    "summary": "Delete J Track",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/submissions/j-track": {
    "summary": "My J Track",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/submissions/processing-jobs": {
    "summary": "Submission Processing Jobs",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "items": {
                "$ref": "#/components/schemas/SubmissionProcessingJobRead"
              },
              "type": "array"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/submissions/processing-jobs/{job_id}/cancel": {
    "summary": "Cancel Submission Processing Job",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SubmissionProcessingJobRead"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/submissions/targets": {
    "summary": "Submission Targets",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SubmissionTargetsResponse"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/submissions/upload-intents": {
    "summary": "Create Submission Upload Intent",
    "tags": [
      "submissions"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SubmissionUploadIntentRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/submissions/upload-intents/{intent_id}": {
    "summary": "Cancel Submission Upload Intent",
    "tags": [
      "submissions"
    ],
    "responses": {
      "204": {
        "description": "Successful Response"
      }
    }
  },
  "POST /api/v1/submissions/upload-intents/{intent_id}/complete": {
    "summary": "Complete Submission Upload Intent",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SubmissionProcessingJobRead"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/submissions/upload-intents/{intent_id}/content": {
    "summary": "Upload Intent Local Content",
    "tags": [
      "submissions"
    ],
    "responses": {
      "204": {
        "description": "Successful Response"
      }
    }
  },
  "GET /api/v1/submissions/upload-intents/{intent_id}/status": {
    "summary": "Submission Upload Intent Status",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SubmissionProcessingJobRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/submissions/{submission_id}": {
    "summary": "Delete Submission",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/submissions/{submission_id}/download": {
    "summary": "Download Own Submission",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/submissions/{submission_id}/download-metadata": {
    "summary": "Own Submission Download Metadata",
    "tags": [
      "submissions"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/DownloadPreparation"
            }
          }
        }
      }
    }
  },
  "GET /api/v1/submissions/{submission_id}/preview-manifest": {
    "summary": "Submission Preview Manifest",
    "tags": [
      "preview"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/PreviewManifestRead"
            }
          }
        }
      }
    }
  },
  "POST /api/v1/submissions/{submission_id}/replace": {
    "summary": "Replace Submission",
    "tags": [
      "submissions"
    ],
    "deprecated": true,
    "requestContentType": "multipart/form-data",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/StoredFileRead"
            }
          }
        }
      }
    }
  },
  "PATCH /api/v1/submissions/{submission_id}/track": {
    "summary": "Update Submission Track",
    "tags": [
      "submissions"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/StoredFileRead"
            }
          }
        }
      }
    }
  },
  "DELETE /api/v1/swap/me": {
    "summary": "Legacy Cancel My Swap",
    "tags": [
      "swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "GET /api/v1/swap/me": {
    "summary": "My Swap",
    "tags": [
      "swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SwapMeRead"
            }
          }
        }
      }
    }
  },
  "PUT /api/v1/swap/me": {
    "summary": "Legacy Update My Swap",
    "tags": [
      "swap"
    ],
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  },
  "POST /api/v1/swap/me/roll": {
    "summary": "Roll My Swap",
    "tags": [
      "swap"
    ],
    "requestContentType": "application/json",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "$ref": "#/components/schemas/SwapMeRead"
            }
          }
        }
      }
    }
  },
  "GET /health": {
    "summary": "Health",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {
              "additionalProperties": true,
              "type": "object"
            }
          }
        }
      }
    }
  },
  "GET /{path}": {
    "summary": "Frontend Fallback",
    "responses": {
      "200": {
        "description": "Successful Response",
        "content": {
          "application/json": {
            "schema": {}
          }
        }
      }
    }
  }
};
