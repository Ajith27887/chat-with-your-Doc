import { ApiError, type UploadResult } from "./api";

export type Notice = { tone: "info" | "success" | "error"; text: string };

// Plain-language feedback for an upload's response.
export function uploadNotice(fileName: string, result: UploadResult): Notice {
  switch (result.status) {
    case "processing":
      return {
        tone: "success",
        text:
          result.versionNumber > 1
            ? `Uploaded “${fileName}” as version ${result.versionNumber}. Its status is shown below.`
            : `Uploaded “${fileName}”. Its status is shown below.`,
      };
    case "unchanged":
      return { tone: "info", text: `“${fileName}” is the same as the current version, so nothing changed.` };
    case "already_processing":
      return { tone: "info", text: `“${fileName}” is already being processed.` };
  }
}

// Plain-language explanation for a failed upload. 401 is handled by the
// caller (it sends the user to sign in).
export function uploadErrorNotice(fileName: string, err: unknown): Notice {
  if (err instanceof ApiError) {
    switch (err.status) {
      case 413:
        return { tone: "error", text: `“${fileName}” is over 25 MB, the largest file you can upload.` };
      case 415:
        return { tone: "error", text: `“${fileName}” can't be read: only PDF, DOCX and TXT files are supported.` };
      case 404:
        return { tone: "error", text: "That document no longer exists. Refresh the page." };
      case 400:
        return { tone: "error", text: `The upload didn't arrive in one piece (${err.message}). Please try again.` };
    }
  }
  return { tone: "error", text: `Uploading “${fileName}” failed. Please try again in a moment.` };
}

// Feedback for a delete. 401 is handled by the caller.
export function deleteNotice(title: string, err?: unknown): Notice {
  if (err === undefined) return { tone: "success", text: `Deleted “${title}”.` };
  if (err instanceof ApiError && err.status === 404) {
    return { tone: "info", text: `“${title}” was already deleted.` };
  }
  return { tone: "error", text: `Deleting “${title}” failed. Please try again in a moment.` };
}
