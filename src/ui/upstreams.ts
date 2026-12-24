/** What the Servers page sends when it saves. */

export type UpstreamRow = {
  id: string;
  name: string;
  url: string;
  hostId: string;
  secret: string;
  enabled: boolean;
  acceptEnvironment: boolean;
};

export function upstreamsToSave(rows: UpstreamRow[]) {
  return rows.map((row) => ({
    id: row.id || undefined,
    name: row.name,
    url: row.url,
    hostId: row.hostId,
    // Blank means "keep the stored one"; the UI never receives secrets.
    secret: row.secret,
    enabled: row.enabled,
    acceptEnvironment: row.acceptEnvironment,
  }));
}
