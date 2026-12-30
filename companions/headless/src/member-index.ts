import type { Database } from 'bun:sqlite';
import { encode, hash, isDigest } from '@keewebx/crypto';
import type { RevisionSnapshot, VaultRevision } from '@keewebx/sync/revision';
import { verifyMemberEdit, type MemberEdit, type OfflineGrant } from '@keewebx/sync/offline';
import { StorageError } from './errors';

export type MemberOrigin = Pick<OfflineGrant, 'networkId' | 'owner' | 'node' | 'sourceId'>;
type Author = Pick<OfflineGrant, 'recipient' | 'id'>;
export interface MemberSource extends MemberOrigin, Author, MemberEdit {}

export interface MemberWrite {
    source: MemberSource;
    publication?: { root: string; authors: readonly Author[] };
}

export interface MemberRecord extends MemberSource {
    ordinal: number;
    revisionId: string;
    ready: number;
    applied: number;
    ownerAtAck: string | null;
    ownerResult: string | null;
}

export interface AppliedSnapshot { ownerAtAck: string; ownerResult: string }

// Separate the member chain from the original owner's ordinary catalog ID.
export function memberVault({ networkId, node, owner, sourceId, recipient, id }: MemberOrigin & Author) {
    return hash(encode('kwx/member-backup/1', networkId, node, owner, sourceId, recipient, id).buffer);
}

// An optional index of the existing signed revisions. Old stores stay untouched
// until the first member upload. The ordinal, unlike a device clock, survives
// restarts and VACUUM and orders concurrent authors on this node.
const schema = `CREATE TABLE IF NOT EXISTS member_edits (
    ordinal INTEGER PRIMARY KEY,
    vaultId TEXT NOT NULL, revisionId TEXT NOT NULL,
    networkId TEXT NOT NULL, owner TEXT NOT NULL, node TEXT NOT NULL,
    sourceId TEXT NOT NULL, recipient TEXT NOT NULL, id TEXT NOT NULL,
    base TEXT NOT NULL, head TEXT NOT NULL, signature TEXT NOT NULL,
    ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)),
    applied INTEGER NOT NULL DEFAULT 0 CHECK(applied IN (0,1)),
    ownerAtAck TEXT, ownerResult TEXT,
    CHECK((ownerAtAck IS NULL) = (ownerResult IS NULL)),
    UNIQUE(vaultId, head), UNIQUE(vaultId, revisionId)
) STRICT;
CREATE INDEX IF NOT EXISTS member_edits_pending ON member_edits (vaultId, ordinal) WHERE applied=0;
CREATE TABLE IF NOT EXISTS member_tips (
    networkId TEXT, owner TEXT, node TEXT, sourceId TEXT,
    root TEXT NOT NULL, ordinal INTEGER NOT NULL,
    PRIMARY KEY(networkId, owner, node, sourceId)
) STRICT, WITHOUT ROWID`;

function exists(db: Database) {
    const tables = db.query<{ count: number }, []>(`SELECT count(*) AS count FROM sqlite_schema
        WHERE type='table' AND name IN ('member_edits', 'member_tips')`).get();
    if (!tables || tables.count === 1) throw new StorageError('integrity');
    return tables.count === 2;
}

// Called only inside the same transaction as the revision and storage receipt.
export function indexMemberEdit(db: Database, revision: VaultRevision, { source: entry, publication }: MemberWrite) {
    if (entry.head !== revision.contentHash || entry.node !== revision.deviceId) throw new StorageError('integrity');
    if (!exists(db)) db.exec(schema);
    const inserted = db.query(`INSERT OR ABORT INTO member_edits (
        vaultId, revisionId, networkId, owner, node, sourceId, recipient, id, base, head, signature
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
        revision.vaultId, revision.revisionId, entry.networkId, entry.owner, entry.node, entry.sourceId,
        entry.recipient, entry.id, entry.base, entry.head, entry.signature
    );
    if (inserted.changes !== 1) throw new StorageError('integrity');
    if (!publication) return;
    // Compare and publish inside the same BEGIN IMMEDIATE as the revision.
    // Losing a race produces a normal owner-only pending edit, never a fork
    // that another recipient can mistake for the current shared snapshot.
    const { root, authors } = publication;
    const current = memberTip(db, entry, root);
    const visible = current && authors.some(a => a.id === current.id && a.recipient === current.recipient);
    if (entry.base !== (visible ? current.head : root)) return;
    const advanced = db.query(`INSERT INTO member_tips (networkId, owner, node, sourceId, root, ordinal)
        VALUES (?,?,?,?,?,?) ON CONFLICT(networkId, owner, node, sourceId) DO UPDATE SET
        root=excluded.root, ordinal=excluded.ordinal`).run(
        entry.networkId, entry.owner, entry.node, entry.sourceId, root, inserted.lastInsertRowid
    );
    if (advanced.changes !== 1) throw new StorageError('integrity');
}

const columns = `ordinal, revisionId, networkId, owner, node, sourceId, recipient, id,
    base, head, signature, ready, applied, ownerAtAck, ownerResult`;

export function memberRecord(db: Database, vaultId: string, head?: string) {
    if (!exists(db)) return;
    const row = head === undefined ?
        db.query<MemberRecord, [string]>(`SELECT ${columns} FROM member_edits
            WHERE vaultId=? AND applied=0 ORDER BY ordinal LIMIT 1`).get(vaultId) :
        db.query<MemberRecord, [string, string]>(`SELECT ${columns} FROM member_edits
            WHERE vaultId=? AND head=?`).get(vaultId, head);
    return checked(row);
}

// A losing concurrent submission is queued for its owner without advancing
// the public member tip. Its contents may supersede a login in the old vault.
// A merged result may also be acknowledged before the replacement is uploaded.
export function pendingMemberChanges(db: Database, source: MemberOrigin, head: string) {
    if (!exists(db)) return false;
    return !!db.query(`SELECT 1 FROM member_edits
        WHERE networkId=? AND owner=? AND node=? AND sourceId=?
          AND (applied=0 OR (ownerAtAck=? AND ownerResult<>?)) LIMIT 1`)
        .get(source.networkId, source.owner, source.node, source.sourceId, head, head);
}

export function memberTip(db: Database, source: MemberOrigin, root: string) {
    if (!exists(db)) return;
    const tip = db.query<{ ordinal: number; root: string }, string[]>(`SELECT ordinal, root FROM member_tips
        WHERE networkId=? AND owner=? AND node=? AND sourceId=?`).get(
        source.networkId, source.owner, source.node, source.sourceId
    );
    if (!tip) return;
    const row = checked(db.query<MemberRecord, [number]>(
        `SELECT ${columns} FROM member_edits WHERE ordinal=?`).get(tip.ordinal));
    if (!row || row.networkId !== source.networkId || row.owner !== source.owner ||
        row.node !== source.node || row.sourceId !== source.sourceId) throw new StorageError('integrity');
    if (row.head === root) return;
    if (!row.applied) return row;
    // An ACK means the owner merged locally. Uploading that result can lag
    // behind the ACK, or a subsequent save can supersede it entirely. Keep
    // serving the member's tip while the node has either pre-merge snapshot.
    if (row.ownerResult && root === row.ownerResult) return;
    if (root === row.ownerAtAck || root === tip.root) return row;
}

function checked(row: MemberRecord | null) {
    if (!row) return;
    if (!Number.isSafeInteger(row.ordinal) || row.ordinal <= 0 || (row.applied !== 0 && row.applied !== 1) ||
        (row.ready !== 0 && row.ready !== 1) || (row.applied && !row.ready) ||
        ((row.ownerAtAck !== null || row.ownerResult !== null) &&
            (!row.applied || !isDigest(row.ownerAtAck) || !isDigest(row.ownerResult)))) {
        throw new StorageError('integrity');
    }
    return row;
}

// The member tables are optional for existing installations. If present,
// an integrity check must also reject orphaned queues and incorrect authors.
export function inspectMemberIndex(db: Database, vault?: string) {
    if (!exists(db)) return;
    const missing = db.query(`SELECT 1 FROM member_edits AS m LEFT JOIN revisions AS r
        USING(vaultId,revisionId) WHERE r.revisionId IS NULL ${vault ? 'AND m.vaultId=?' : ''} LIMIT 1`);
    if (missing.get(...(vault ? [vault] : []))) throw new StorageError('integrity');
    if (!vault && db.query(`SELECT 1 FROM member_tips AS t LEFT JOIN member_edits AS m
        USING(networkId,owner,node,sourceId,ordinal) WHERE m.ordinal IS NULL LIMIT 1`).get()) {
        throw new StorageError('integrity');
    }
    const match = db.query<MemberRecord, [string, string]>(`SELECT ${columns} FROM member_edits
        WHERE vaultId=? AND revisionId=?`);
    return async ({ revision, bytes }: RevisionSnapshot) => {
        const row = checked(match.get(revision.vaultId, revision.revisionId));
        if (!row) return;
        if (row.node !== revision.deviceId || row.head !== revision.contentHash ||
            await memberVault(row) !== revision.vaultId) throw new StorageError('integrity');
        try { await verifyMemberEdit(row, row, bytes); }
        catch { throw new StorageError('integrity'); }
    };
}

export function acknowledgeMemberEdit(db: Database, vaultId: string, entry: MemberRecord, applied?: AppliedSnapshot) {
    const updated = db.query(`UPDATE member_edits SET applied=1, ownerAtAck=?, ownerResult=?
        WHERE ordinal=? AND vaultId=? AND revisionId=? AND head=? AND ready=1 AND applied=0`)
        .run(applied?.ownerAtAck ?? null, applied?.ownerResult ?? null, entry.ordinal, vaultId, entry.revisionId, entry.head);
    if (updated.changes !== 1) throw new StorageError('integrity');
}

// One exported file tracks the latest revision in this author's chain.
// Every prior version remains independently available from SQLite.
export function markMemberReady(db: Database, vaultId: string, ordinal: number) {
    const updated = db.query('UPDATE member_edits SET ready=1 WHERE vaultId=? AND ordinal<=? AND ready=0')
        .run(vaultId, ordinal);
    if (!updated.changes) throw new StorageError('integrity');
}
