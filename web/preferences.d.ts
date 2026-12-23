export interface PreferenceDeclaration { key: string; label: string; default: string; values: { id: string; label: string }[] }
/** A renderer in the page's own code, and what it offers in the settings. */
export interface PreferenceOwner { id: string; preferences?: PreferenceDeclaration[] }
/** A declaration with the name its value is stored under, `pref:<widget id>:<key>`. */
export interface Preference extends PreferenceDeclaration { name: string }
export interface PreferenceStore { get(k: string): unknown; set(k: string, v: unknown): void }
export function registry(widgets: PreferenceOwner[]): Preference[];
export function preferenceValue(store: PreferenceStore, preference: Preference): string;
export function setPreference(store: PreferenceStore, preference: Preference, value: string): void;
export function onPreference(f: () => void): () => void;
export function staleKeys(keys: string[], declared: Preference[]): string[];
