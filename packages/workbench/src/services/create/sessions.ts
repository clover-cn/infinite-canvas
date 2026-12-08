import { storage } from "@workbench/services/storage/runtime";
import { GenerationRecordDeletion, updateGenerationRecord } from "@workbench/services/generation-records";
import { notifyCreateSessionsChanged } from "@workbench/lib/create-sessions-events";
import { deleteAgentThread, renameAgentThread } from "@workbench/services/create/agent-logs";
import { sessionIdOf, type CreateLog } from "@workbench/services/create/logs";

type SessionKind = "image" | "video" | "audio";

function collection(kind: SessionKind) {
    return kind === "image" ? storage.imageRecords : kind === "video" ? storage.videoRecords : storage.audioRecords;
}

async function readRecords(id: string) {
    const records: Array<{ kind: SessionKind; id: string; generationId: string }> = [];
    for (const kind of ["image", "video", "audio"] as const) {
        await collection(kind).iterate<CreateLog, void>((record) => {
            if (record?.id && sessionIdOf(record) === id) records.push({ kind, id: record.id, generationId: record.generationId });
        });
    }
    return records;
}

export async function renameCreateSession(id: string, title: string) {
    const next = title.trim();
    if (!next) throw new Error("CREATE_SESSION_TITLE_REQUIRED");
    await renameAgentThread(id, next);
    for (const { kind, id: recordId, generationId } of await readRecords(id)) {
        await updateGenerationRecord<CreateLog>(kind, recordId, generationId, (row) =>
            sessionIdOf(row) === id && row.title !== next ? { ...row, title: next } : row);
    }
    notifyCreateSessionsChanged();
}

export async function deleteCreateSession(id: string) {
    const records = await readRecords(id);
    for (const kind of ["image", "video", "audio"] as const) {
        const ids = records.filter((item) => item.kind === kind).map((item) => item.id);
        if (ids.length) await new GenerationRecordDeletion(kind, ids).remove(new AbortController().signal);
    }
    await deleteAgentThread(id);
    notifyCreateSessionsChanged();
}
