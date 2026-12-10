import crypto from 'node:crypto';

// Persistent "linked device" records (WhatsApp-Web style). The server stores
// ONLY random identifiers and SHA-256 hashes of per-device secrets. It never
// holds encryption keys: the AES-GCM key lives in the client (URL fragment at
// pairing time, then IndexedDB), so a leaked link database can't decrypt anything.
//
// This in-memory implementation has an async interface so it can be swapped
// for Redis/Postgres in production without touching the handlers. In-memory
// means links vanish on restart; clients then get LINK_NOT_FOUND and re-pair.

const sha256 = (s) => crypto.createHash('sha256').update(s).digest();
const newId = (prefix) => `${prefix}_${crypto.randomBytes(16).toString('base64url')}`;

export class InMemoryLinkStore {
  #devices = new Map(); // deviceId -> { secretHash: Buffer, linkIds: Set }
  #links = new Map(); // linkId -> { linkId, ownerDeviceId, guestDeviceId, createdAt, lastSeenAt }
  #byOwner = new Map(); // ownerDeviceId -> Set<linkId>

  #mintDevice() {
    const deviceId = newId('dev');
    // 256-bit secret: high-entropy, so a fast hash is appropriate (no need for bcrypt).
    const deviceSecret = crypto.randomBytes(32).toString('base64url');
    this.#devices.set(deviceId, { secretHash: sha256(deviceSecret), linkIds: new Set() });
    return { deviceId, deviceSecret };
  }

  async verifyDevice(deviceId, deviceSecret) {
    if (typeof deviceId !== 'string' || typeof deviceSecret !== 'string' || deviceSecret.length > 256) return false;
    const device = this.#devices.get(deviceId);
    const presented = sha256(deviceSecret);
    return device ? crypto.timingSafeEqual(presented, device.secretHash) : false;
  }

  /**
   * ownerDeviceId / guestDeviceId are pre-VERIFIED existing device ids, or null
   * to mint a fresh device identity for that side.
   * Returns { limitReached } | { selfLink } | { link, isNew, credentials:{host,guest} }.
   * Credentials are non-null only when newly minted (secret is shown exactly once).
   */
  async createLink({ ownerDeviceId = null, guestDeviceId = null, maxLinksPerOwner }) {
    if (ownerDeviceId && ownerDeviceId === guestDeviceId) return { selfLink: true };

    if (ownerDeviceId && guestDeviceId) {
      for (const linkId of this.#byOwner.get(ownerDeviceId) ?? []) {
        const existing = this.#links.get(linkId);
        if (existing.guestDeviceId === guestDeviceId) {
          existing.lastSeenAt = Date.now();
          return { link: { ...existing }, isNew: false, credentials: { host: null, guest: null } };
        }
      }
    }
    if (ownerDeviceId && (this.#byOwner.get(ownerDeviceId)?.size ?? 0) >= maxLinksPerOwner) {
      return { limitReached: true };
    }

    const hostCred = ownerDeviceId ? null : this.#mintDevice();
    const guestCred = guestDeviceId ? null : this.#mintDevice();
    const link = {
      linkId: newId('lnk'),
      ownerDeviceId: ownerDeviceId ?? hostCred.deviceId,
      guestDeviceId: guestDeviceId ?? guestCred.deviceId,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.#links.set(link.linkId, link);
    this.#devices.get(link.ownerDeviceId).linkIds.add(link.linkId);
    this.#devices.get(link.guestDeviceId).linkIds.add(link.linkId);
    if (!this.#byOwner.has(link.ownerDeviceId)) this.#byOwner.set(link.ownerDeviceId, new Set());
    this.#byOwner.get(link.ownerDeviceId).add(link.linkId);
    return { link: { ...link }, isNew: true, credentials: { host: hostCred, guest: guestCred } };
  }

  async getLink(linkId) {
    const l = typeof linkId === 'string' ? this.#links.get(linkId) : null;
    return l ? { ...l } : null;
  }

  async touch(linkId) {
    const l = this.#links.get(linkId);
    if (l) l.lastSeenAt = Date.now();
  }

  async deleteLink(linkId) {
    const link = this.#links.get(linkId);
    if (!link) return null;
    this.#links.delete(linkId);
    this.#byOwner.get(link.ownerDeviceId)?.delete(linkId);
    if (this.#byOwner.get(link.ownerDeviceId)?.size === 0) this.#byOwner.delete(link.ownerDeviceId);
    for (const id of [link.ownerDeviceId, link.guestDeviceId]) {
      const d = this.#devices.get(id);
      d?.linkIds.delete(linkId);
      if (d && d.linkIds.size === 0) this.#devices.delete(id); // GC orphaned identities
    }
    return link;
  }

  async sweepIdle(maxIdleMs) {
    const cutoff = Date.now() - maxIdleMs;
    let removed = 0;
    for (const l of [...this.#links.values()]) {
      if (l.lastSeenAt < cutoff) { await this.deleteLink(l.linkId); removed += 1; }
    }
    return removed;
  }
}
