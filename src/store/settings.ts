import { readFile } from 'node:fs/promises';
import { z } from 'zod';

const SettingsSchema = z
  .object({
    modelRoot: z.string().min(1).optional(),
    /**
     * Every name except `lexical` selects the hybrid ranking. The list has no
     * `hybrid`, because version 0.2.0 reads the same file and rejects a new name.
     */
    strategy: z.enum(['meta', 'fusion', 'concept', 'lexical', 'information']).optional()
  })
  .strict();
export type MetaSettings = z.infer<typeof SettingsSchema>;

export async function readMetaSettings(dbPath: string): Promise<MetaSettings> {
  try {
    return SettingsSchema.parse(JSON.parse(await readFile(dbPath + '.meta.json', 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
}
