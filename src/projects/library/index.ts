import architectureStudio from './architecture-studio.json';
import studioTracker from './studio-status-tracker.json';

export interface LibraryTemplate {
  key: string;
  name: string;
  description: string;
  kind: 'studio' | 'furniture' | 'execution';
  /** key of a TRACKER_LIBRARY entry to install and link, so new projects from this template get that tracker */
  trackerKey?: string;
  items: Array<{ key: string; name: string; dependsOn: string[] }>;
}

/** Ready-made project templates an enterprise can install with one click (they become ordinary editable templates). */
export const TEMPLATE_LIBRARY: LibraryTemplate[] = [architectureStudio as LibraryTemplate];

export interface LibraryTracker {
  key: string;
  kind: 'studio' | 'furniture' | 'execution';
  name: string;
  description: string;
  statusOptions: string[];
  stages: any[];
}

/** Ready-made tracker (stage / section / item checklist) templates. */
export const TRACKER_LIBRARY: LibraryTracker[] = [{ ...studioTracker, kind: 'studio' as const }];
