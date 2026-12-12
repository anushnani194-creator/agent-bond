export async function apiFetch<T = unknown>(
  path: string,
  options?: { method?: string; body?: unknown }
): Promise<T> {
  const res = await fetch(path, {
    method: options?.method ?? 'GET',
    headers: options?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  });

  if (res.status === 401) {
    throw new Error('UNAUTHORIZED');
  }

  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export interface UploadedFile {
  token: string;
  name: string;
  mime: string;
  size: number;
  /** False when the agent can't read this type (it still gets the file). */
  readable: boolean;
  note: string | null;
}

/** Uploads one file for the web chat; it's converted on the server so the agent can read it. */
export async function uploadFile(file: File): Promise<UploadedFile> {
  const res = await fetch('/api/uploads', {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name) },
    body: file,
    credentials: 'same-origin',
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  const data = (await res.json().catch(() => ({}))) as UploadedFile & { error?: string };
  if (!res.ok) throw new Error(data.error || `Upload failed (${res.status})`);
  return data;
}

export const fileUrl = (ref: string, download = false) => `/api/files?ref=${encodeURIComponent(ref)}${download ? '&download=1' : ''}`;
