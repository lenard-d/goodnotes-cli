// Types that the modules of the PDF sync share. This file has no code.
import type { Background, DocumentInfo, DocumentState, ItemInfo, ItemView } from './library.ts';
import type { PDFInfo } from './native-files.ts';
import type { DirectImportResult, DirectNotebook } from './direct-import.ts';

/** The committed version of a vault PDF before the sync replaced or removed it. */
export interface Recovery { sha256: string; head: string }

/** A replacement or deletion that has started. It stays in the state until it is settled. */
export interface PendingOperation {
  operation: 'publish' | 'delete' | 'create'; documentId: string; before: string | null; after?: string; recovery: Recovery | null; aside?: string;
}

/** The link between one vault PDF, one Goodnotes notebook and one Auto Backup file. */
export interface Binding {
  path: string; documentId: string; goodnotesPath: string; backup: string; hash: string | null; status: 'active' | 'deleted' | 'new'; linked: string;
  deleted?: string; published?: string; renamed?: { from: string; at: string };
  reviewedBackup?: string; initialRecovery?: Recovery; recovery?: Recovery | null;
  observed?: { signature: string; since: number }; interrupted?: PendingOperation & { reason: string };
  remote?: { etag: string; hash: string; modified?: number };
}

export interface ImportRequest {
  path: string; hash: string; pageCount: number; parentId: string; beforeIds: string[]; requested: string;
  status: 'requested' | 'delivery-uncertain' | 'written' | 'applied' | 'deleted'; direct?: boolean; documentId?: string; attachmentFile?: string;
}
export interface ImportHold { hash: string | null; reason: string; since: number; untilChanged?: boolean }
export interface ImportFormat { key: string; goodnotes: string; supported: boolean; reason?: string }
export interface FormerBackup { backup: string; documentId: string }

/** The contents of `state.json`. */
export interface SyncState {
  schema: number; profileId: string; vault: string; inbox: string; scope: string; parentId: string; rootId: string; parentPath: string;
  mirrorDeletes: boolean; bindings: Binding[]; imports: ImportRequest[]; autoDiscover?: boolean; created: string;
  pending?: PendingOperation; formerBackups?: FormerBackup[]; autoImport?: { include: string[]; exclude: string[] };
  importHolds?: Record<string, ImportHold>; importFormat?: ImportFormat;
}
export interface Profile { directory: string; state: SyncState }

/** One line of a sync report. Each action adds its own details. */
export interface SyncResult {
  action: string; path?: string; documentId?: string; reason?: string; hash?: string; status?: number;
  unsupportedFormat?: boolean; untilChanged?: boolean; [detail: string]: unknown;
}

/** Source PDFs of a notebook. They are compared only for new links and imports. */
interface SourceHashes { backgroundHash?: string | null; backgroundHashes?: string[]; uncheckedBackgrounds?: Background[] }
export type SyncDocument = DocumentState & SourceHashes;
export type ActiveDocument = DocumentInfo & { state: 'active' } & SourceHashes;
export type Validate = (path: string) => PDFInfo;

/** Access to Goodnotes and to the clock. Tests replace it. */
export interface SyncDependencies {
  validate: Validate;
  now(): number;
  document(id: string): SyncDocument;
  folder(selector: string): ItemView;
  documents(parentId: string): ActiveDocument[];
  descendants(parentId: string): ActiveDocument[];
  notebooks(): ItemView[];
  checkParent(state: SyncState): void;
  requestImport(file: string): unknown;
  itemInfo(id: string): ItemInfo & { deleted?: boolean };
  notebookText?(document: ActiveDocument): string[];
  directImport?(notebooks: DirectNotebook[], onPlan: (plans: DirectImportResult[]) => void): DirectImportResult[];
  hasDocumentEvents?(documentId: string): boolean;
  /** Paths whose backup was downloaded in this run. Without a connection, it is not set. */
  availableBackups?: Set<string | undefined>;
  settled?: SyncResult[];
}

export type Notify = (title: string, message: string) => void;
export interface WatchReport {
  at?: string; ok: boolean; error?: string; importFormat?: Omit<ImportFormat, 'key'>; transfers?: SyncResult[]; [detail: string]: unknown;
}
export interface SyncContext {
  store: string; app: string; now?: () => number; notify?: Notify; alert?: (report: WatchReport) => void; importAlert?: (report: WatchReport) => void;
}

/** The command-line options that the sync commands read. */
export interface SyncOptions {
  vault?: string; scope?: string; inbox?: string; parent?: string; discover?: boolean; document?: string; backup?: string; connection?: string;
  interval?: string; 'accept-goodnotes'?: boolean; direct?: boolean; include?: string[]; exclude?: string[]; off?: boolean; on?: boolean;
  folder?: string; runtime?: string; root?: string; identity?: string;
}
