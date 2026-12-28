/*---------------------------------------------------------------------------------------------
*  Local patch: file-based IPC bridge that lets an external MCP server manage bookmarks in the
*  running extension host (add / list / remove), without going through the UI and without
*  opening any network port.
*
*  Protocol (all under ~/.bookmarks-mcp/ipc):
*    - client writes  requests/<id>.json  (atomically via rename) with
*        { id, op: "add" | "list" | "remove", params: {...} }
*    - bridge writes  responses/<id>.json with
*        { id, ok: true, result } | { id, ok: false, error }
*    - client deletes the request/response files after reading.
*--------------------------------------------------------------------------------------------*/

import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { createFile, File } from "./core/file";
import { Controller } from "./core/controller";
import { indexOfBookmark, sortBookmarks } from "./core/operations";
import { getRelativePath } from "./utils/fs";
import { updateLinesWithBookmarkContext } from "./gutter/editorLineNumberContext";

export interface AutomationBridgeHost {
    getControllers: () => Controller[];
    getActiveController: () => Controller;
    saveWorkspaceState: () => void;
    updateDecorations: () => void;
    refreshSidebar: () => void;
}

interface BookmarkInput {
    file: string;
    line: number;   // 1-based
    label: string;
}

const BASE_DIR = path.join(os.homedir(), ".bookmarks-mcp");
const IPC_DIR = path.join(BASE_DIR, "ipc");
const REQUESTS_DIR = path.join(IPC_DIR, "requests");
const RESPONSES_DIR = path.join(IPC_DIR, "responses");
const STATUS_FILE = path.join(IPC_DIR, "bridge.json");

function resolveTarget(host: AutomationBridgeHost, file: string): { controller: Controller; absPath: string; uri: vscode.Uri } {
    const controllers = host.getControllers();
    let absPath: string;
    if (path.isAbsolute(file)) {
        absPath = path.normalize(file);
    } else {
        const firstControllerRoot = controllers[0]?.workspaceFolder?.uri.fsPath;
        const base = firstControllerRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!base) {
            throw new Error("No workspace folder is open");
        }
        absPath = path.normalize(path.join(base, file));
    }

    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(absPath));
    let controller = folder
        ? controllers.find(c => c.workspaceFolder && c.workspaceFolder.uri.fsPath === folder.uri.fsPath)
        : undefined;
    if (!controller) {
        controller = controllers[0];
    }
    if (!controller) {
        throw new Error("No bookmark controller available");
    }
    return { controller, absPath, uri: vscode.Uri.file(absPath) };
}

function relativePathFor(controller: Controller, uri: vscode.Uri): string {
    return controller.workspaceFolder
        ? getRelativePath(controller.workspaceFolder.uri.path, uri.path)
        : uri.path;
}

function ensureFileEntry(controller: Controller, uri: vscode.Uri): File {
    const rel = relativePathFor(controller, uri);
    let entry = controller.fromUri(uri);
    if (!entry) {
        entry = createFile(rel);
        controller.files.push(entry);
    }
    return entry;
}

function addBookmark(host: AutomationBridgeHost, input: BookmarkInput) {
    if (!input || !input.file) {
        throw new Error("file is required");
    }
    if (!Number.isInteger(input.line) || input.line < 1) {
        throw new Error("line must be a 1-based integer");
    }
    if (typeof input.label !== "string" || input.label.length === 0) {
        throw new Error("label is required");
    }

    const { controller, absPath, uri } = resolveTarget(host, input.file);
    if (!fs.existsSync(absPath)) {
        throw new Error(`File not found: ${absPath}`);
    }

    const entry = ensureFileEntry(controller, uri);
    const line0 = input.line - 1;

    // Replace an existing bookmark on the same line (mirrors the edit-label flow).
    const existingIndex = indexOfBookmark(entry, line0);
    if (existingIndex > -1) {
        controller.removeBookmark(existingIndex, line0, entry);
    }
    // addBookmark with a label is synchronous in practice (no line preview needed).
    controller.addBookmark(new vscode.Position(line0, 0), input.label, entry);
    sortBookmarks(entry);

    host.saveWorkspaceState();
    host.updateDecorations();
    host.refreshSidebar();
    if (controller.activeFile === entry) {
        updateLinesWithBookmarkContext(entry);
    }

    return {
        file: entry.path,
        absPath,
        line: input.line,
        label: input.label,
        replaced: existingIndex > -1
    };
}

function removeBookmark(host: AutomationBridgeHost, input: { file: string; line: number }) {
    if (!input || !input.file) {
        throw new Error("file is required");
    }
    if (!Number.isInteger(input.line) || input.line < 1) {
        throw new Error("line must be a 1-based integer");
    }
    const { controller, uri } = resolveTarget(host, input.file);
    const entry = controller.fromUri(uri);
    if (!entry) {
        throw new Error(`No bookmarks stored for ${input.file}`);
    }
    const line0 = input.line - 1;
    const idx = indexOfBookmark(entry, line0);
    if (idx < 0) {
        throw new Error(`No bookmark at ${input.file}:${input.line}`);
    }
    controller.removeBookmark(idx, line0, entry);
    host.saveWorkspaceState();
    host.updateDecorations();
    host.refreshSidebar();
    if (controller.activeFile === entry) {
        updateLinesWithBookmarkContext(entry);
    }
    return { file: entry.path, line: input.line, removed: true };
}

function listBookmarks(host: AutomationBridgeHost) {
    const result: { file: string; absPath: string; line: number; column: number; label: string }[] = [];
    for (const controller of host.getControllers()) {
        const root = controller.workspaceFolder?.uri.fsPath;
        for (const file of controller.files) {
            if (!file.bookmarks || file.bookmarks.length === 0) {
                continue;
            }
            for (const b of file.bookmarks) {
                result.push({
                    file: file.path,
                    absPath: root && !path.isAbsolute(file.path) ? path.normalize(path.join(root, file.path)) : file.path,
                    line: b.line + 1,
                    column: b.column + 1,
                    label: b.label || ""
                });
            }
        }
    }
    return result;
}

function writeResponse(id: string, payload: { ok: boolean; result?: unknown; error?: string }): void {
    const target = path.join(RESPONSES_DIR, `${id}.json`);
    const tmp = path.join(RESPONSES_DIR, `.${id}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ id, ...payload }), "utf-8");
    fs.renameSync(tmp, target);
}

function handleRequest(host: AutomationBridgeHost, raw: string): void {
    let id = "";
    try {
        const req = JSON.parse(raw);
        id = String(req.id ?? "");
        if (!id) {
            return;
        }
        switch (req.op) {
            case "add": {
                const params = req.params || {};
                const items: BookmarkInput[] = Array.isArray(params) ? params : Array.isArray(params.bookmarks) ? params.bookmarks : [params];
                const results = items.map(item => addBookmark(host, item));
                writeResponse(id, { ok: true, result: { results, bookmarks: listBookmarks(host) } });
                break;
            }
            case "remove":
                writeResponse(id, { ok: true, result: { ...removeBookmark(host, req.params || {}), bookmarks: listBookmarks(host) } });
                break;
            case "list":
                writeResponse(id, { ok: true, result: { bookmarks: listBookmarks(host) } });
                break;
            default:
                writeResponse(id, { ok: false, error: `Unknown op: ${req.op}` });
        }
    } catch (error) {
        if (id) {
            writeResponse(id, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    }
}

export function registerAutomationBridge(host: AutomationBridgeHost): vscode.Disposable {
    try {
        fs.mkdirSync(REQUESTS_DIR, { recursive: true });
        fs.mkdirSync(RESPONSES_DIR, { recursive: true });
        fs.writeFileSync(STATUS_FILE, JSON.stringify({
            pid: process.pid,
            startedAt: new Date().toISOString(),
            workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)
        }, null, 2));
    } catch (error) {
        console.error("[bookmarks-mcp] failed to prepare ipc dirs:", error);
    }

    const processFile = (name: string) => {
        if (!name.endsWith(".json") || name.startsWith(".")) {
            return;
        }
        const filePath = path.join(REQUESTS_DIR, name);
        try {
            const raw = fs.readFileSync(filePath, "utf-8");
            fs.unlinkSync(filePath);
            handleRequest(host, raw);
        } catch (error) {
            console.error("[bookmarks-mcp] failed to process request:", name, error);
        }
    };

    // Drain anything that arrived while the extension was not running.
    try {
        for (const name of fs.readdirSync(REQUESTS_DIR)) {
            processFile(name);
        }
    } catch {
        // ignore
    }

    let watcher: fs.FSWatcher | undefined;
    try {
        watcher = fs.watch(REQUESTS_DIR, (_event, filename) => {
            if (!filename) {
                return;
            }
            const names = String(filename).split(path.sep);
            for (const name of names) {
                processFile(name);
            }
        });
    } catch (error) {
        console.error("[bookmarks-mcp] failed to watch requests dir:", error);
    }

    return new vscode.Disposable(() => {
        try {
            watcher?.close();
            if (fs.existsSync(STATUS_FILE)) {
                fs.unlinkSync(STATUS_FILE);
            }
        } catch {
            // ignore
        }
    });
}
