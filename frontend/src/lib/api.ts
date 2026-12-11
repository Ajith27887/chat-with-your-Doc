// Every call to the backend goes through api(), so the session cookie is
// always sent (credentials: "include").
const API_URL = process.env.NEXT_PUBLIC_API_URL;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!API_URL) throw new Error("NEXT_PUBLIC_API_URL is not set (see frontend/.env.local)");
  const headers = new Headers(init.headers);
  // FormData sets its own multipart Content-Type (with the boundary).
  if (init.body !== undefined && !(init.body instanceof FormData) && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const res = await fetch(`${API_URL}${path}`, { ...init, headers, credentials: "include" });
  if (!res.ok) {
    // The backend's error shape is { error: { message } }.
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new ApiError(res.status, body?.error?.message ?? res.statusText);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export type User = { id: string; email: string };

// The signed-in user, or null when logged out.
export async function getMe(): Promise<User | null> {
  try {
    return (await api<{ user: User }>("/auth/me")).user;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null;
    throw e;
  }
}

export async function signInWithGoogle(credential: string): Promise<User> {
  const { user } = await api<{ user: User }>("/auth/google", {
    method: "POST",
    body: JSON.stringify({ credential }),
  });
  return user;
}

export function logout(): Promise<void> {
  return api<void>("/auth/logout", { method: "POST" });
}

export function getAuthConfig(): Promise<{ googleClientId: string | null }> {
  return api("/auth/config");
}

// --- Documents ---

export type DocumentWarning = { text: string; important: boolean };
export type VersionStatus = "processing" | "ready" | "failed";

export type DocumentItem = {
  id: string;
  title: string;
  mimeType: string;
  updatedAt: string;
  // The version that answers questions; null until one is ready.
  active: null | {
    versionId: string;
    versionNumber: number;
    summary: string | null;
    warnings: DocumentWarning[];
    pageCount: number | null;
    parseMethod: "llm" | "text" | null;
    createdAt: string;
  };
  // The newest upload, whose status the list shows.
  latest: {
    versionId: string;
    versionNumber: number;
    status: VersionStatus;
    error: string | null;
    warnings: DocumentWarning[];
    createdAt: string;
  };
};

export type UploadResult = {
  documentId: string;
  versionId: string;
  versionNumber: number;
  status: "processing" | "unchanged" | "already_processing";
};

export async function listDocuments(): Promise<DocumentItem[]> {
  return (await api<{ documents: DocumentItem[] }>("/documents")).documents;
}

function fileForm(file: File) {
  const form = new FormData();
  form.append("file", file);
  return form;
}

export function uploadDocument(file: File): Promise<UploadResult> {
  return api("/documents", { method: "POST", body: fileForm(file) });
}

export function uploadVersion(documentId: string, file: File): Promise<UploadResult> {
  return api(`/documents/${encodeURIComponent(documentId)}/versions`, { method: "POST", body: fileForm(file) });
}

// Deletes the document, every version and its files. Answers that cited it
// become "Source deleted".
export function deleteDocument(documentId: string): Promise<void> {
  return api(`/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" });
}
