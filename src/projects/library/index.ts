import architectureStudio from './architecture-studio.json';

export interface LibraryTemplate {
  key: string;
  name: string;
  description: string;
  items: Array<{ key: string; name: string; dependsOn: string[] }>;
}

/** Ready-made project templates an enterprise can install with one click (they become ordinary editable templates). */
export const TEMPLATE_LIBRARY: LibraryTemplate[] = [architectureStudio];
