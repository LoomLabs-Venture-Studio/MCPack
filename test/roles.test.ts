import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ToolIndexEntry, RoleConfig } from '../src/types.js';
import {
  resolveRoleAccess,
  isToolAllowed,
  validateRoleConfig,
  snapshotRoleConfig,
} from '../src/roles.js';

function makeIndex(names: string[]): ToolIndexEntry[] {
  return names.map((name) => ({
    name,
    description: `${name} description`,
    keywords: [],
    schemaKeywords: [],
    schema: { name, inputSchema: { type: 'object' as const } },
  }));
}

describe('resolveRoleAccess', () => {
  it('filters tools based on role config (ROLE-01)', () => {
    const roles: RoleConfig = {
      admin: ['toolA', 'toolB'],
      viewer: ['toolA'],
    };
    const index = makeIndex(['toolA', 'toolB', 'toolC']);

    const adminResults = resolveRoleAccess('admin', roles, index);
    expect(adminResults.map((r) => r.name).sort()).toEqual(['toolA', 'toolB']);

    const viewerResults = resolveRoleAccess('viewer', roles, index);
    expect(viewerResults.map((r) => r.name)).toEqual(['toolA']);
  });

  it('returns all tools when role has wildcard (ROLE-02)', () => {
    const roles: RoleConfig = {
      admin: '*',
      viewer: ['toolA'],
    };
    const index = makeIndex(['toolA', 'toolB', 'toolC']);

    const results = resolveRoleAccess('admin', roles, index);
    expect(results.length).toBe(3);
  });

  it('returns only allowed tools with correct count (ROLE-03)', () => {
    const roles: RoleConfig = {
      viewer: ['toolA', 'toolC'],
    };
    const index = makeIndex(['toolA', 'toolB', 'toolC', 'toolD', 'toolE']);

    const results = resolveRoleAccess('viewer', roles, index);
    expect(results.length).toBe(2);
    expect(results.map((r) => r.name).sort()).toEqual(['toolA', 'toolC']);
  });

  it('returns all tools when roles is undefined (no roles config)', () => {
    const index = makeIndex(['toolA', 'toolB']);

    const results = resolveRoleAccess('anyRole', undefined, index);
    expect(results.length).toBe(2);
  });

  it('returns no tools when roles is an empty object (fails closed; setup refuses it)', () => {
    const index = makeIndex(['toolA', 'toolB']);

    expect(resolveRoleAccess('anyRole', {}, index)).toEqual([]);
    expect(resolveRoleAccess(undefined, {}, index)).toEqual([]);
  });

  it('returns empty array for unknown role (unknown role)', () => {
    const roles: RoleConfig = {
      admin: ['toolA'],
    };
    const index = makeIndex(['toolA', 'toolB']);

    const results = resolveRoleAccess('hacker', roles, index);
    expect(results).toEqual([]);
  });

  it('returns empty array when role is undefined (no role on session)', () => {
    const roles: RoleConfig = {
      admin: ['toolA'],
    };
    const index = makeIndex(['toolA', 'toolB']);

    const results = resolveRoleAccess(undefined, roles, index);
    expect(results).toEqual([]);
  });

  it('resolves role inheritance (role inheritance)', () => {
    const roles: RoleConfig = {
      admin: ['writer', 'toolC'],
      writer: ['toolA', 'toolB'],
    };
    const index = makeIndex(['toolA', 'toolB', 'toolC']);

    const results = resolveRoleAccess('admin', roles, index);
    expect(results.map((r) => r.name).sort()).toEqual(['toolA', 'toolB', 'toolC']);
  });

  it('handles role inheritance cycles without infinite loop (cycle protection)', () => {
    const roles: RoleConfig = {
      a: ['b'],
      b: ['a'],
    };
    const index = makeIndex(['toolA', 'toolB']);

    // Should not hang - should return empty since neither role has actual tools
    const results = resolveRoleAccess('a', roles, index);
    expect(results).toEqual([]);
  });

  it('propagates wildcard through inheritance (wildcard inheritance)', () => {
    const roles: RoleConfig = {
      admin: ['writer'],
      writer: '*',
    };
    const index = makeIndex(['toolA', 'toolB', 'toolC']);

    const results = resolveRoleAccess('admin', roles, index);
    expect(results.length).toBe(3);
  });
});

describe('isToolAllowed', () => {
  it('checks if specific tool is accessible to a role', () => {
    const roles: RoleConfig = {
      admin: ['toolA', 'toolB'],
      viewer: ['toolA'],
    };

    expect(isToolAllowed('toolA', 'admin', roles)).toBe(true);
    expect(isToolAllowed('toolB', 'admin', roles)).toBe(true);
    expect(isToolAllowed('toolC', 'admin', roles)).toBe(false);
    expect(isToolAllowed('toolA', 'viewer', roles)).toBe(true);
    expect(isToolAllowed('toolB', 'viewer', roles)).toBe(false);
  });

  it('returns true for all tools when no roles config', () => {
    expect(isToolAllowed('anything', 'admin', undefined)).toBe(true);
    expect(isToolAllowed('anything', undefined, undefined)).toBe(true);
  });

  it('returns false when roles is an empty object (fails closed; setup refuses it)', () => {
    expect(isToolAllowed('anything', 'admin', {})).toBe(false);
    expect(isToolAllowed('anything', undefined, {})).toBe(false);
  });

  it('returns false when role is undefined', () => {
    const roles: RoleConfig = { admin: ['toolA'] };
    expect(isToolAllowed('toolA', undefined, roles)).toBe(false);
  });

  it('returns true for wildcard role', () => {
    const roles: RoleConfig = { admin: '*' };
    expect(isToolAllowed('anyTool', 'admin', roles)).toBe(true);
  });

  it('resolves inheritance for isToolAllowed', () => {
    const roles: RoleConfig = {
      admin: ['writer', 'toolC'],
      writer: ['toolA', 'toolB'],
    };
    expect(isToolAllowed('toolA', 'admin', roles)).toBe(true);
    expect(isToolAllowed('toolC', 'admin', roles)).toBe(true);
  });
});

// ─── Prototype-named roles and tools (own-property lookups only) ─────────────

describe('prototype names resolve as own properties only', () => {
  const PROTO_NAMES = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

  it.each(PROTO_NAMES)(
    'an undefined session role "%s" sees no tools and does not throw',
    (name) => {
      const roles: RoleConfig = { admin: '*', viewer: ['toolA'] };
      const index = makeIndex(['toolA', 'toolB']);

      expect(resolveRoleAccess(name, roles, index)).toEqual([]);
      expect(isToolAllowed('toolA', name, roles)).toBe(false);
    },
  );

  it.each([...PROTO_NAMES, 'valueOf'])(
    'list entry "%s" is a tool name, not an inherited Object.prototype member',
    (name) => {
      const roles: RoleConfig = { custom: [name] };
      const index = makeIndex([name, 'toolB']);

      expect(isToolAllowed(name, 'custom', roles)).toBe(true);
      expect(isToolAllowed('toolB', 'custom', roles)).toBe(false);
      expect(resolveRoleAccess('custom', roles, index).map((e) => e.name)).toEqual([name]);
    },
  );

  it.each(PROTO_NAMES)(
    'a role defined as an own property "%s" resolves normally, including inheritance',
    (name) => {
      // JSON.parse creates own properties, including an own "__proto__" key.
      const roles = JSON.parse(
        `{"${name}": ["toolA"], "child": ["${name}", "toolB"]}`,
      ) as RoleConfig;
      expect(Object.hasOwn(roles, name)).toBe(true);
      const index = makeIndex(['toolA', 'toolB', 'toolC']);

      expect(resolveRoleAccess(name, roles, index).map((e) => e.name)).toEqual(['toolA']);
      expect(resolveRoleAccess('child', roles, index).map((e) => e.name).sort()).toEqual([
        'toolA',
        'toolB',
      ]);
      expect(isToolAllowed('toolC', 'child', roles)).toBe(false);
    },
  );

  it('red-team configuration: prototype role and tool names no longer crash resolution', () => {
    const roles: RoleConfig = {
      admin: '*',
      billing: ['admin'],
      support: ['billing', 'list_invoices'],
    };

    expect(() => isToolAllowed('list_invoices', 'toString', roles)).not.toThrow();
    expect(isToolAllowed('list_invoices', 'toString', roles)).toBe(false);
    expect(() => isToolAllowed('valueOf', 'custom', { custom: ['valueOf'] })).not.toThrow();
    expect(isToolAllowed('valueOf', 'custom', { custom: ['valueOf'] })).toBe(true);
  });
});

// ─── Role/tool name collisions (refused at setup) ────────────────────────────

describe('validateRoleConfig: role/tool name collisions', () => {
  // The red-team configuration: "billing" was meant as a tool in support's
  // list, but it is also a role that inherits admin's '*'.
  const RED_TEAM_ROLES: RoleConfig = {
    admin: '*',
    billing: ['admin'],
    support: ['billing', 'list_invoices'],
  };

  it('documents the escalation the setup check prevents', () => {
    // Resolution alone reads a role-named entry as inheritance, so support
    // reaches admin's wildcard. validateRoleConfig refuses this config.
    expect(isToolAllowed('secret_delete_all', 'support', RED_TEAM_ROLES)).toBe(true);
  });

  it('refuses the red-team configuration when "billing" is also a tool', () => {
    expect(() =>
      validateRoleConfig(RED_TEAM_ROLES, ['billing', 'list_invoices', 'secret_delete_all']),
    ).toThrow('MCPack: "billing" is used as both a role name and a tool name.');
  });

  it('refuses an overlap even when no role list refers to it', () => {
    const roles: RoleConfig = { billing: ['list_invoices'], viewer: ['list_invoices'] };
    expect(() => validateRoleConfig(roles, ['billing', 'list_invoices'])).toThrow(
      /"billing" is used as both a role name and a tool name/,
    );
  });

  it('names every overlapping name once', () => {
    const roles: RoleConfig = { admin: '*', billing: ['admin'], viewer: ['toolA'] };
    expect(() =>
      validateRoleConfig(roles, ['billing', 'admin', 'toolA', 'billing']),
    ).toThrow('MCPack: "billing", "admin" are each used as both a role name and a tool name.');
  });

  it('accepts an omitted roles config', () => {
    expect(() => validateRoleConfig(undefined, ['toolA'])).not.toThrow();
  });

  it('accepts roles whose names do not overlap tool names', () => {
    expect(() => validateRoleConfig(RED_TEAM_ROLES, ['list_invoices', 'secret_delete_all'])).not.toThrow();
  });

  it('does not report tools named like Object.prototype members as collisions', () => {
    const tools = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
    expect(() => validateRoleConfig({ admin: '*' }, tools)).not.toThrow();
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'refuses a defined role "%s" that is also a tool name',
    (name) => {
      const roles = JSON.parse(`{"${name}": ["toolA"]}`) as RoleConfig;
      expect(() => validateRoleConfig(roles, [name, 'toolA'])).toThrow(
        `MCPack: "${name}" is used as both a role name and a tool name.`,
      );
    },
  );
});

// ─── Empty roles config ─────────────────────────────────────────────────────

describe('empty roles config', () => {
  it('red-team check: an empty roles object no longer allows every tool', () => {
    expect(isToolAllowed('secret_delete_all', undefined, {})).toBe(false);
    expect(resolveRoleAccess(undefined, {}, makeIndex(['secret_delete_all']))).toHaveLength(0);
  });

  it('validateRoleConfig refuses an empty roles object', () => {
    expect(() => validateRoleConfig({}, ['toolA'])).toThrow(
      'MCPack: config.roles is empty, so no session could see any tool.',
    );
  });

  it('validateRoleConfig still accepts an omitted roles config (no RBAC)', () => {
    expect(() => validateRoleConfig(undefined, ['toolA'])).not.toThrow();
  });
});

// ─── Setup snapshot of the role config ───────────────────────────────────────

describe('snapshotRoleConfig', () => {
  it('returns undefined for an omitted roles config', () => {
    expect(snapshotRoleConfig(undefined, ['toolA'])).toBeUndefined();
  });

  it('returns a frozen, prototype-free deep copy', () => {
    const shared = ['toolA'];
    const source: RoleConfig = { viewer: shared, editor: ['viewer', 'toolB'], admin: '*' };

    const copy = snapshotRoleConfig(source, ['toolA', 'toolB'])!;

    expect(copy).toEqual(source);
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.isFrozen(copy)).toBe(true);
    expect(Object.isFrozen(copy.viewer)).toBe(true);
    expect(copy.viewer).not.toBe(shared);
    expect(() => (copy.viewer as string[]).push('toolB')).toThrow(TypeError);
  });

  it('is not affected by later changes to the source', () => {
    const shared = ['toolA'];
    const source: RoleConfig = { viewer: shared, support: shared };
    const copy = snapshotRoleConfig(source, ['toolA', 'toolB', 'toolC'])!;

    shared.push('toolB');
    source.admin = '*';
    source.viewer = ['toolC'];

    expect(Object.keys(copy)).toEqual(['viewer', 'support']);
    expect(copy.viewer).toEqual(['toolA']);
    expect(copy.support).toEqual(['toolA']);
    expect(isToolAllowed('toolB', 'support', copy)).toBe(false);
  });

  it('copies own keys only', () => {
    const source = Object.create({ inherited: '*' }) as RoleConfig;
    source.viewer = ['toolA'];

    const copy = snapshotRoleConfig(source, ['toolA'])!;

    expect(Object.keys(copy)).toEqual(['viewer']);
    expect(isToolAllowed('toolA', 'inherited', copy)).toBe(false);
  });

  it('keeps an own "__proto__" role as an ordinary role', () => {
    const source = JSON.parse('{"__proto__": ["toolA"], "child": ["__proto__"]}') as RoleConfig;

    const copy = snapshotRoleConfig(source, ['toolA'])!;

    expect(Object.hasOwn(copy, '__proto__')).toBe(true);
    expect(isToolAllowed('toolA', 'child', copy)).toBe(true);
  });

  it('validates the copy', () => {
    expect(() => snapshotRoleConfig({}, ['toolA'])).toThrow('MCPack: config.roles is empty');
    expect(() => snapshotRoleConfig({ toolA: '*' }, ['toolA'])).toThrow(
      'MCPack: "toolA" is used as both a role name and a tool name.',
    );
  });
});

// ─── roles must be an object or undefined ────────────────────────────────────

describe('only an omitted roles config means "no RBAC"', () => {
  const NOT_AN_OBJECT: Array<[string, unknown]> = [
    ['null', null],
    ['false', false],
    ['0', 0],
    ["''", ''],
    ['true', true],
    ['1', 1],
    ["'admin'", 'admin'],
    ['[]', []],
    ["['admin']", ['admin']],
    ['a function', () => ({ admin: '*' })],
  ];

  it.each(NOT_AN_OBJECT)('snapshotRoleConfig refuses roles = %s', (_label, value) => {
    expect(() => snapshotRoleConfig(value as RoleConfig, ['toolA'])).toThrow(
      'MCPack: config.roles must be an object of role definitions, or left out entirely to run without RBAC',
    );
  });

  it('explains how a YAML roles key can load as null', () => {
    expect(() => snapshotRoleConfig(null as unknown as RoleConfig, ['toolA'])).toThrow(
      'but it is null. A YAML "roles:" key whose entries are all commented out loads as null.',
    );
  });

  it('describes the value it refused', () => {
    const describe = (value: unknown) => {
      try {
        snapshotRoleConfig(value as RoleConfig, ['toolA']);
        return 'accepted';
      } catch (e) {
        return (e as Error).message.match(/but it is (.*?)\./)![1];
      }
    };
    expect(describe(false)).toBe('boolean false');
    expect(describe(0)).toBe('number 0');
    expect(describe('')).toBe('the string ""');
    expect(describe([])).toBe('an array');
    expect(describe(() => 1)).toBe('a function');
  });

  it.each(NOT_AN_OBJECT)('role checks fail closed if roles = %s reaches them', (_label, value) => {
    const roles = value as RoleConfig;
    expect(resolveRoleAccess('admin', roles, makeIndex(['toolA']))).toEqual([]);
    expect(isToolAllowed('toolA', 'admin', roles)).toBe(false);
  });

  it('roles = undefined still means no RBAC', () => {
    expect(snapshotRoleConfig(undefined, ['toolA'])).toBeUndefined();
    expect(resolveRoleAccess('anyRole', undefined, makeIndex(['toolA']))).toHaveLength(1);
    expect(isToolAllowed('toolA', undefined, undefined)).toBe(true);
  });
});

// ─── Each role value must be '*' or an array of strings ──────────────────────

describe("role values must be '*' or an array of strings", () => {
  it('refuses a string role value that would be read character by character', () => {
    // 'so' iterated as ['s', 'o']: 's' is a role set to '*', so viewer got everything.
    const roles = { viewer: 'so', s: '*' } as unknown as RoleConfig;

    expect(() => snapshotRoleConfig(roles, ['toolA'])).toThrow(
      `MCPack: role "viewer" must be '*' or an array of tool and role names, but it is the string "so".`,
    );
  });

  it('a string role value that reaches the role checks allows nothing', () => {
    const roles = { viewer: 'so', s: '*' } as unknown as RoleConfig;

    expect(isToolAllowed('toolA', 'viewer', roles)).toBe(false);
    expect(resolveRoleAccess('viewer', roles, makeIndex(['toolA']))).toEqual([]);
  });

  const BAD_VALUES: Array<[string, unknown, string]> = [
    ["''", '', 'the string ""'],
    ["'all'", 'all', 'the string "all"'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['1', 1, 'number 1'],
    ['true', true, 'boolean true'],
    ['{}', {}, 'an object'],
    ["['toolA', 1]", ['toolA', 1], 'an array whose entry 1 is number 1'],
    ["['toolA', null]", ['toolA', null], 'an array whose entry 1 is null'],
    ["[, 'toolA']", [, 'toolA'], 'an array whose entry 0 is undefined'],
  ];

  it.each(BAD_VALUES)('refuses viewer = %s', (_label, value, described) => {
    const roles = { viewer: value, admin: '*' } as unknown as RoleConfig;
    expect(() => snapshotRoleConfig(roles, ['toolA'])).toThrow(
      `MCPack: role "viewer" must be '*' or an array of tool and role names, but it is ${described}.`,
    );
  });

  it.each([
    ["'*'", '*'],
    ['[]', []],
    ["['toolA']", ['toolA']],
    ["['admin', 'toolA']", ['admin', 'toolA']],
  ])('accepts viewer = %s', (_label, value) => {
    const roles = { viewer: value, admin: '*' } as RoleConfig;
    expect(() => snapshotRoleConfig(roles, ['toolA'])).not.toThrow();
  });
});

// ─── A tool named like a role is never callable ──────────────────────────────

describe('isToolAllowed denies a tool whose name is a role name', () => {
  it('even for a wildcard role', () => {
    const roles: RoleConfig = { admin: '*', billing: ['toolA'] };
    expect(isToolAllowed('billing', 'admin', roles)).toBe(false);
    expect(isToolAllowed('toolA', 'admin', roles)).toBe(true);
  });

  it('even when a role list names it', () => {
    const roles: RoleConfig = { support: ['billing'], billing: ['toolA'] };
    expect(isToolAllowed('billing', 'support', roles)).toBe(false);
    expect(isToolAllowed('toolA', 'support', roles)).toBe(true);
  });
});

// ─── Near collisions: case and Unicode form (warn, don't throw) ──────────────

describe('validateRoleConfig warns about names that differ only in case or Unicode form', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function warnings(roles: RoleConfig, tools: string[]): string[] {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => validateRoleConfig(roles, tools)).not.toThrow();
    return warnSpy.mock.calls.map((call) => String(call[0]));
  }

  it('warns for a case-only difference', () => {
    const out = warnings({ Billing: ['list_invoices'] }, ['billing', 'list_invoices']);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('role "Billing" and tool "billing" differ only in letter case or Unicode form');
  });

  it('warns for a fullwidth spelling (NFKC)', () => {
    const out = warnings({ 'ｂｉｌｌｉｎｇ': ['list_invoices'] }, ['billing', 'list_invoices']);
    expect(out[0]).toContain('role "ｂｉｌｌｉｎｇ" and tool "billing"');
  });

  it('warns for a ligature spelling (NFKC)', () => {
    const out = warnings({ 'ﬁle_admin': ['list_invoices'] }, ['file_admin', 'list_invoices']);
    expect(out[0]).toContain('role "ﬁle_admin" and tool "file_admin"');
  });

  it('lists every pair in one warning', () => {
    const out = warnings({ Billing: ['x'], ADMIN: '*' }, ['billing', 'admin', 'x']);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('role "Billing" and tool "billing"; role "ADMIN" and tool "admin"');
  });

  it('does not warn when names differ in more than case or Unicode form', () => {
    expect(warnings({ billing_admin: ['billing'] }, ['billing'])).toEqual([]);
  });

  it('ignores a tool listed without a string name', () => {
    expect(warnings({ admin: '*' }, [undefined as unknown as string, 'toolA'])).toEqual([]);
  });

  it('still throws, without warning, for an exact match', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => validateRoleConfig({ billing: ['x'] }, ['billing', 'x'])).toThrow(
      /used as both a role name and a tool name/,
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
