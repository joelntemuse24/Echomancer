import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { NotFoundError, requireSession } from "@/lib/auth/guard";
import { handleApiError } from "@/lib/errors";
import { ensureTtsJobColumns } from "@/lib/tts/schema-migrate";
import { execute, executeBatch, query } from "@/lib/turso";

const id = z.string().uuid();
const name = z.string().trim().min(1).max(60);
const action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name }),
  z.object({ action: z.literal("rename"), id, name }),
  z.object({ action: z.literal("remove"), id }),
  z.object({ action: z.literal("move"), id: id.nullable(), jobs: z.array(id).min(1).max(100) }),
]);

async function listFolders(userId: string) {
  const folders = await query<{ id: string; name: string }>(
    `SELECT id, name FROM library_folders WHERE user_id = ? ORDER BY name COLLATE NOCASE, id`,
    [userId]
  );
  const assignments = await query<{ id: string; folder_id: string }>(
    `SELECT jobs.id, library_folders.id AS folder_id FROM jobs
     JOIN library_folders ON library_folders.id = jobs.library_folder_id AND library_folders.user_id = jobs.user_id
     WHERE jobs.user_id = ? AND jobs.deleted_at IS NULL`,
    [userId]
  );
  return NextResponse.json({ folders, assignments }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: NextRequest) {
  try {
    const { userId } = await requireSession(request);
    await ensureTtsJobColumns();
    return await listFolders(userId);
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const { userId } = await requireSession(request);
    const parsed = action.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "Invalid folder request." }, { status: 400 });
    await ensureTtsJobColumns();
    const command = parsed.data;
    switch (command.action) {
      case "create":
        await execute(`INSERT INTO library_folders (id, user_id, name) VALUES (?, ?, ?)`, [randomUUID(), userId, command.name]);
        break;
      case "rename": {
        const result = await execute(`UPDATE library_folders SET name = ? WHERE id = ? AND user_id = ?`, [command.name, command.id, userId]);
        if (!result.rowsAffected) throw new NotFoundError("Folder not found");
        break;
      }
      case "remove": {
        const [, removed] = await executeBatch([
          {
            sql: `UPDATE jobs SET library_folder_id = NULL WHERE user_id = ? AND library_folder_id = ?
                  AND EXISTS (SELECT 1 FROM library_folders WHERE id = ? AND user_id = ?)`,
            args: [userId, command.id, command.id, userId],
          },
          { sql: `DELETE FROM library_folders WHERE id = ? AND user_id = ?`, args: [command.id, userId] },
        ]);
        if (!removed?.rowsAffected) throw new NotFoundError("Folder not found");
        break;
      }
      case "move": {
        const ids = [...new Set(command.jobs)];
        const placeholders = ids.map(() => "?").join(", ");
        const result = await execute(
          `WITH eligible AS MATERIALIZED (
             SELECT id FROM jobs WHERE user_id = ? AND deleted_at IS NULL AND id IN (${placeholders})
           )
           UPDATE jobs SET library_folder_id = ?
           WHERE id IN (SELECT id FROM eligible) AND (SELECT COUNT(*) FROM eligible) = ?
             AND (? IS NULL OR EXISTS (SELECT 1 FROM library_folders WHERE id = ? AND user_id = ?))`,
          [userId, ...ids, command.id, ids.length, command.id, command.id, userId]
        );
        if (result.rowsAffected !== ids.length) throw new NotFoundError("Folder or title not found");
        break;
      }
      default: {
        const unexpected: never = command;
        throw new Error(`Unexpected folder action: ${unexpected}`);
      }
    }
    return await listFolders(userId);
  } catch (error) {
    return handleApiError(error);
  }
}
