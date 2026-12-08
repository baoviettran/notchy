import { describe, expect, it } from 'vitest';
import capability from '../../../src-tauri/capabilities/main.json';

type Permission = string | { identifier: string; allow?: { path: string }[] };

describe('main window capability', () => {
	it('scopes opener open-path to app data so "Open backup folder" is not forbidden', () => {
		const permissions = capability.permissions as Permission[];
		// The opener plugin denies every path when open-path carries no scope.
		expect(permissions).not.toContain('opener:allow-open-path');
		const openPath = permissions.find(
			(p): p is Exclude<Permission, string> => typeof p !== 'string' && p.identifier === 'opener:allow-open-path'
		);
		expect(openPath?.allow).toEqual([{ path: '$APPDATA/profiles/**' }]);
	});
});
