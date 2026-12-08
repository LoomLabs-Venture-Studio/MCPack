import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { ToolIndexEntry, RoleConfig } from '../src/types.js';
import {
  resolveRoleAccess,
  isToolAllowed,
  snapshotRoleConfig,
  isPrototypeMemberName,
  describeValue,
  PROTOTYPE_MEMBER_NAMES,
} from '../src/roles.js';

/** The v2 role rules (ADR-004 decision 13), as both entry points pass them after 17-23. */
const ENFORCE = { mode: 'enforce' } as const;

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

describe('prototype names: refused at startup, resolved as own properties only', () => {
  const PROTO_NAMES = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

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
    'list entry "%s" is refused at startup; resolution reads it as a tool name, never an Object.prototype member',
    (name) => {
      const roles: RoleConfig = { custom: [name] };
      const index = makeIndex([name, 'toolB']);

      expect(() => snapshotRoleConfig(roles, ['toolB'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a tools entry of role "custom", but it is the name of an Object.prototype member`,
      );

      expect(isToolAllowed(name, 'custom', roles)).toBe(true);
      expect(isToolAllowed('toolB', 'custom', roles)).toBe(false);
      expect(resolveRoleAccess('custom', roles, index).map((e) => e.name)).toEqual([name]);
    },
  );

  it.each(PROTO_NAMES)(
    'a role defined as an own property "%s" is refused at startup; resolution still works without throwing',
    (name) => {
      // JSON.parse creates own properties, including an own "__proto__" key.
      const roles = JSON.parse(
        `{"${name}": ["toolA"], "child": ["${name}", "toolB"]}`,
      ) as RoleConfig;
      expect(Object.hasOwn(roles, name)).toBe(true);
      const index = makeIndex(['toolA', 'toolB', 'toolC']);

      expect(() => snapshotRoleConfig(roles, ['toolA', 'toolB', 'toolC'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a role name, but it is the name of an Object.prototype member`,
      );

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

describe('role/tool name collisions (RR-1, refused by snapshotRoleConfig)', () => {
  // The red-team configuration: "billing" was meant as a tool in support's
  // list, but it is also a role that inherits admin's '*'.
  const RED_TEAM_ROLES: RoleConfig = {
    admin: '*',
    billing: ['admin'],
    support: ['billing', 'list_invoices'],
  };

  beforeEach(() => {
    // RED_TEAM_ROLES uses v1 lists, which the snapshot converts with a deprecation warning.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('documents the escalation the setup check prevents', () => {
    // Resolution alone reads a role-named entry as inheritance, so support
    // reaches admin's wildcard. snapshotRoleConfig refuses this config.
    expect(isToolAllowed('secret_delete_all', 'support', RED_TEAM_ROLES)).toBe(true);
  });

  it('refuses the red-team configuration when "billing" is also a tool', () => {
    expect(() =>
      snapshotRoleConfig(RED_TEAM_ROLES, ['billing', 'list_invoices', 'secret_delete_all'], ENFORCE),
    ).toThrow('MCPack: "billing" is used as both a role name and a tool name.');
  });

  it('refuses an overlap even when no role list refers to it', () => {
    const roles: RoleConfig = { billing: { tools: ['list_invoices'] }, viewer: { tools: ['list_invoices'] } };
    expect(() => snapshotRoleConfig(roles, ['billing', 'list_invoices'], ENFORCE)).toThrow(
      /"billing" is used as both a role name and a tool name/,
    );
  });

  it('names every overlapping name once', () => {
    const roles: RoleConfig = { admin: '*', billing: ['admin'], viewer: ['toolA'] };
    expect(() =>
      snapshotRoleConfig(roles, ['billing', 'admin', 'toolA', 'billing'], ENFORCE),
    ).toThrow('MCPack: "billing", "admin" are each used as both a role name and a tool name.');
  });

  it('accepts roles whose names do not overlap tool names', () => {
    expect(() => snapshotRoleConfig(RED_TEAM_ROLES, ['list_invoices', 'secret_delete_all'], ENFORCE)).not.toThrow();
  });

  it('refuses tools named like Object.prototype members as such names, not as collisions', () => {
    const tools = ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf'];
    for (const tool of tools) {
      expect(() => snapshotRoleConfig({ admin: '*' }, [tool], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(tool)} is used as a tool name, but it is the name of an Object.prototype member`,
      );
    }
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])(
    'refuses a defined role "%s" that is also a tool name, as an Object.prototype member name',
    (name) => {
      const roles = JSON.parse(`{"${name}": {"tools": ["toolA"]}}`) as RoleConfig;
      expect(() => snapshotRoleConfig(roles, [name, 'toolA'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a role name, but it is the name of an Object.prototype member`,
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

  it('snapshotRoleConfig refuses an empty roles object', () => {
    expect(() => snapshotRoleConfig({}, ['toolA'], ENFORCE)).toThrow(
      'MCPack: config.roles is empty, so no caller could see any tool.',
    );
  });
});

// ─── Setup snapshot of the role config ───────────────────────────────────────

describe('snapshotRoleConfig', () => {
  it('returns undefined for an omitted roles config only with allowAll: true; without it, refuses', () => {
    expect(snapshotRoleConfig(undefined, ['toolA'], { mode: 'enforce', allowAll: true })).toBeUndefined();
    expect(() => snapshotRoleConfig(undefined, ['toolA'], ENFORCE)).toThrow(
      'MCPack: config.roles is missing, so no caller could see any tool.',
    );
  });

  it('returns a frozen, prototype-free deep copy', () => {
    const shared = ['toolA'];
    const source: RoleConfig = { viewer: shared, editor: ['viewer', 'toolB'], admin: '*' };

    const copy = snapshotRoleConfig(source, ['toolA', 'toolB'], ENFORCE)!;

    // v1 lists come back converted to { inherits, tools } (D-17-26).
    expect({ ...copy }).toEqual({
      viewer: { inherits: [], tools: ['toolA'] },
      editor: { inherits: ['viewer'], tools: ['toolB'] },
      admin: { inherits: [], tools: '*' },
    });
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.isFrozen(copy)).toBe(true);
    expect(Object.isFrozen(copy.viewer)).toBe(true);
    const viewerTools = (copy.viewer as { tools: string[] }).tools;
    expect(viewerTools).not.toBe(shared);
    expect(() => viewerTools.push('toolB')).toThrow(TypeError);
  });

  it('is not affected by later changes to the source', () => {
    const shared = ['toolA'];
    const source: RoleConfig = { viewer: shared, support: shared };
    const copy = snapshotRoleConfig(source, ['toolA', 'toolB', 'toolC'], ENFORCE)!;

    shared.push('toolB');
    source.admin = '*';
    source.viewer = ['toolC'];

    expect(Object.keys(copy)).toEqual(['viewer', 'support']);
    expect(copy.viewer).toEqual({ inherits: [], tools: ['toolA'] });
    expect(copy.support).toEqual({ inherits: [], tools: ['toolA'] });
    expect(isToolAllowed('toolB', 'support', copy)).toBe(false);
  });

  it('copies own keys only', () => {
    const source = Object.create({ inherited: '*' }) as RoleConfig;
    source.viewer = ['toolA'];

    const copy = snapshotRoleConfig(source, ['toolA'], ENFORCE)!;

    expect(Object.keys(copy)).toEqual(['viewer']);
    expect(isToolAllowed('toolA', 'inherited', copy)).toBe(false);
  });

  it('an own "__proto__" role is refused at startup by the v2 rules; resolution reads it as an own key only', () => {
    const source = JSON.parse('{"__proto__": ["toolA"], "child": ["__proto__"]}') as RoleConfig;

    expect(() => snapshotRoleConfig(source, ['toolA'], ENFORCE)).toThrow(
      'MCPack: "__proto__" is used as a role name, but it is the name of an Object.prototype member',
    );

    // A config that skips the snapshot still resolves "__proto__" as the own
    // key it is, never as Object.prototype, and never crashes.
    expect(Object.hasOwn(source, '__proto__')).toBe(true);
    expect(() => isToolAllowed('toolA', 'child', source)).not.toThrow();
    expect(isToolAllowed('toolA', 'child', source)).toBe(true);
  });

  it('validates the copy', () => {
    expect(() => snapshotRoleConfig({}, ['toolA'], ENFORCE)).toThrow('MCPack: config.roles is empty');
    expect(() => snapshotRoleConfig({ toolA: '*' }, ['toolA'], ENFORCE)).toThrow(
      'MCPack: "toolA" is used as both a role name and a tool name.',
    );
  });
});

// ─── roles must be an object or undefined ────────────────────────────────────

describe('roles must be an object; only allowAll: true means "no RBAC"', () => {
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
    expect(() => snapshotRoleConfig(value as RoleConfig, ['toolA'], ENFORCE)).toThrow(
      'MCPack: config.roles must be an object of role definitions, but it is ',
    );
  });

  it('explains how a YAML roles key can load as null', () => {
    expect(() => snapshotRoleConfig(null as unknown as RoleConfig, ['toolA'], ENFORCE)).toThrow(
      'but it is null. A YAML "roles:" key whose entries are all commented out loads as null.',
    );
  });

  it('describes the value it refused', () => {
    const describe = (value: unknown) => {
      try {
        snapshotRoleConfig(value as RoleConfig, ['toolA'], ENFORCE);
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

  it('roles = undefined means no RBAC only with allowAll: true; without it, the snapshot refuses it', () => {
    expect(() => snapshotRoleConfig(undefined, ['toolA'], ENFORCE)).toThrow('MCPack: config.roles is missing');
    expect(snapshotRoleConfig(undefined, ['toolA'], { mode: 'enforce', allowAll: true })).toBeUndefined();
    expect(resolveRoleAccess('anyRole', undefined, makeIndex(['toolA']))).toHaveLength(1);
    expect(isToolAllowed('toolA', undefined, undefined)).toBe(true);
  });
});

// ─── Each role value must be '*' or an array of strings ──────────────────────

describe("role values must be '*', an array of strings or { inherits, tools }", () => {
  it('refuses a string role value that would be read character by character', () => {
    // 'so' iterated as ['s', 'o']: 's' is a role set to '*', so viewer got everything.
    const roles = { viewer: 'so', s: '*' } as unknown as RoleConfig;

    expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
      `MCPack: role "viewer" must be '*', an array of tool and role names, or { inherits, tools }, but it is the string "so".`,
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
    ["['toolA', 1]", ['toolA', 1], 'an array whose entry 1 is number 1'],
    ["['toolA', null]", ['toolA', null], 'an array whose entry 1 is null'],
    ["[, 'toolA']", [, 'toolA'], 'an array whose entry 0 is undefined'],
  ];

  it.each(BAD_VALUES)('refuses viewer = %s', (_label, value, described) => {
    const roles = { viewer: value, admin: '*' } as unknown as RoleConfig;
    expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
      `MCPack: role "viewer" must be '*', an array of tool and role names, or { inherits, tools }, but it is ${described}.`,
    );
  });

  it('refuses viewer = {}, which v2 reads as an { inherits, tools } entry without tools', () => {
    const roles = { viewer: {}, admin: '*' } as unknown as RoleConfig;
    expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
      `MCPack: role "viewer" has no tools. Set tools to '*', to an array of tool names, or to [] for a role that only inherits.`,
    );
  });

  it.each([
    ["'*'", '*'],
    ['[]', []],
    ["['toolA']", ['toolA']],
    ["['admin', 'toolA']", ['admin', 'toolA']],
  ])('accepts viewer = %s', (_label, value) => {
    const roles = { viewer: value, admin: '*' } as RoleConfig;
    expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).not.toThrow();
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

describe('snapshotRoleConfig warns about names that differ only in case or Unicode form', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The roles use the v2 format, so the only warning is the near-collision one.
  function warnings(roles: RoleConfig, tools: string[]): string[] {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => snapshotRoleConfig(roles, tools, ENFORCE)).not.toThrow();
    return warnSpy.mock.calls.map((call) => String(call[0]));
  }

  it('warns for a case-only difference', () => {
    const out = warnings({ Billing: { tools: ['list_invoices'] } }, ['billing', 'list_invoices']);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('role "Billing" and tool "billing" differ only in letter case or Unicode form');
  });

  it('warns for a fullwidth spelling (NFKC)', () => {
    const out = warnings({ 'ｂｉｌｌｉｎｇ': { tools: ['list_invoices'] } }, ['billing', 'list_invoices']);
    expect(out[0]).toContain('role "ｂｉｌｌｉｎｇ" and tool "billing"');
  });

  it('warns for a ligature spelling (NFKC)', () => {
    const out = warnings({ 'ﬁle_admin': { tools: ['list_invoices'] } }, ['file_admin', 'list_invoices']);
    expect(out[0]).toContain('role "ﬁle_admin" and tool "file_admin"');
  });

  it('lists every pair in one warning', () => {
    const out = warnings({ Billing: { tools: ['x'] }, ADMIN: '*' }, ['billing', 'admin', 'x']);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain('role "Billing" and tool "billing"; role "ADMIN" and tool "admin"');
  });

  it('does not warn when names differ in more than case or Unicode form', () => {
    expect(warnings({ billing_admin: { tools: ['billing'] } }, ['billing'])).toEqual([]);
  });

  it('ignores a tool listed without a string name', () => {
    expect(warnings({ admin: '*' }, [undefined as unknown as string, 'toolA'])).toEqual([]);
  });

  it('still throws, without warning, for an exact match', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => snapshotRoleConfig({ billing: { tools: ['x'] } }, ['billing', 'x'], ENFORCE)).toThrow(
      /used as both a role name and a tool name/,
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

// ─── v2 role rules (ADR-004 decision 13; R-36; RR-1 to RR-4) ─────────────────
//
// Each rule runs on the v2 { inherits, tools } format and on v1 lists, which
// the snapshot converts at startup. Configs are built from [name, spec]
// entries so that a name such as "__proto__" becomes an own key.

type Format = 'v2' | 'v1';
const FORMATS: Format[] = ['v2', 'v1'];

interface RoleSpec {
  inherits?: string[];
  tools: string[] | '*';
}

/** A role config in the given format. v1 lists put the inherited roles first. */
function inFormat(format: Format, spec: Record<string, RoleSpec> | Array<[string, RoleSpec]>): RoleConfig {
  const entries = Array.isArray(spec) ? spec : Object.entries(spec);
  return Object.fromEntries(
    entries.map(([name, { inherits = [], tools }]) => [
      name,
      format === 'v2' ? { inherits, tools } : tools === '*' ? '*' : [...inherits, ...tools],
    ]),
  ) as RoleConfig;
}

/** Every Object.prototype member name, plus __proto__ and prototype (RR-2). */
const PROTO_MEMBER_NAMES = [
  ...new Set([...Object.getOwnPropertyNames(Object.prototype), '__proto__', 'prototype']),
];

describe('v2 role rules', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The deprecation warnings the last snapshots printed. */
  function v1Warnings(): string[] {
    return warnSpy.mock.calls
      .map((call: unknown[]) => String(call[0]))
      .filter((text: string) => text.includes('v1 list format'));
  }

  describe('RR-1: a tool named like a role grants nothing beyond itself; overlaps are refused', () => {
    it.each(FORMATS)('RR-1 (%s): the red-team overlap is refused at startup', (format) => {
      const roles = inFormat(format, { admin: { tools: '*' }, reader: { tools: ['admin'] } });
      expect(() => snapshotRoleConfig(roles, ['admin', 'toolA'], ENFORCE)).toThrow(
        'MCPack: "admin" is used as both a role name and a tool name.',
      );
    });

    it.each(FORMATS)('RR-1 (%s): an overlap is refused even when no role lists it', (format) => {
      const roles = inFormat(format, { billing: { tools: ['list_invoices'] }, viewer: { tools: ['list_invoices'] } });
      expect(() => snapshotRoleConfig(roles, ['billing', 'list_invoices'], ENFORCE)).toThrow(
        'MCPack: "billing" is used as both a role name and a tool name.',
      );
    });

    it('RR-1 (v2): a tools entry that names a role is refused at startup', () => {
      const roles = inFormat('v2', { admin: { tools: '*' }, reader: { tools: ['admin'] } });
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        'MCPack: role "reader" lists "admin" in tools, but "admin" is a role. Put role names in inherits',
      );
    });

    it('RR-1 (v1): conversion puts role names in inherits and tool names in tools', () => {
      const roles = inFormat('v1', { reader: { inherits: ['writer'], tools: ['toolA'] }, writer: { tools: ['toolB'] } });
      const snapshot = snapshotRoleConfig(roles, ['toolA', 'toolB', 'toolC'], ENFORCE)!;

      expect(snapshot.reader).toEqual({ inherits: ['writer'], tools: ['toolA'] });
      expect(snapshot.writer).toEqual({ inherits: [], tools: ['toolB'] });
      expect(isToolAllowed('toolB', 'reader', snapshot)).toBe(true);
      expect(isToolAllowed('toolC', 'reader', snapshot)).toBe(false);
    });

    it.each(FORMATS)('RR-1 (%s): resolution never lets a tool named like a role be called, even by a "*" role', (format) => {
      // Built directly, skipping the snapshot that would refuse it.
      const roles = inFormat(format, { super: { tools: '*' }, admin: { tools: ['toolA'] } });
      expect(isToolAllowed('admin', 'super', roles)).toBe(false);
      expect(isToolAllowed('admin', 'admin', roles)).toBe(false);
      expect(isToolAllowed('toolA', 'super', roles)).toBe(true);
    });

    it('RR-1 (v2): resolution reads a tools entry as a tool name, never as the role it names', () => {
      // Built directly: reader's "admin" must not grant admin's "*".
      const roles = inFormat('v2', { admin: { tools: '*' }, reader: { tools: ['admin'] } });
      expect(isToolAllowed('secret_delete_all', 'reader', roles)).toBe(false);
      expect(isToolAllowed('admin', 'reader', roles)).toBe(false);
      expect(resolveRoleAccess('reader', roles, makeIndex(['secret_delete_all', 'toolA']))).toEqual([]);
    });
  });

  describe('RR-2: Object.prototype member names are refused at startup and never crash resolution', () => {
    const CASES = PROTO_MEMBER_NAMES.flatMap((name) => FORMATS.map((format) => [name, format] as const));

    it('PROTOTYPE_MEMBER_NAMES lists every Object.prototype member, __proto__ and prototype', () => {
      expect([...PROTOTYPE_MEMBER_NAMES].sort()).toEqual([...PROTO_MEMBER_NAMES].sort());
      expect(Object.isFrozen(PROTOTYPE_MEMBER_NAMES)).toBe(true);
      for (const name of PROTO_MEMBER_NAMES) expect(isPrototypeMemberName(name)).toBe(true);
      for (const name of ['admin', 'Constructor', 'proto', '']) expect(isPrototypeMemberName(name)).toBe(false);
    });

    it.each(CASES)('RR-2: "%s" as a role name is refused (%s)', (name, format) => {
      const roles = inFormat(format, [[name, { tools: ['toolA'] }], ['admin', { tools: '*' }]]);
      expect(Object.hasOwn(roles, name)).toBe(true);
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a role name, but it is the name of an Object.prototype member`,
      );
    });

    it.each(CASES)('RR-2: "%s" as a tools entry is refused (%s)', (name, format) => {
      const roles = inFormat(format, { custom: { tools: [name, 'toolA'] } });
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a tools entry of role "custom", but it is the name of an Object.prototype member`,
      );
    });

    it.each(PROTO_MEMBER_NAMES)('RR-2: "%s" as an inherits entry is refused (v2)', (name) => {
      const roles = inFormat('v2', { custom: { inherits: [name], tools: ['toolA'] } });
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as an inherits entry of role "custom", but it is the name of an Object.prototype member`,
      );
    });

    it.each(PROTO_MEMBER_NAMES)('RR-2: "%s" as an inherited role in a v1 list is refused (v1)', (name) => {
      // In a v1 list an entry is inheritance only when it names a role, and
      // that role's own name is refused.
      const roles = inFormat('v1', [[name, { tools: ['toolA'] }], ['child', { inherits: [name], tools: [] }]]);
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a role name, but it is the name of an Object.prototype member`,
      );
    });

    it.each(CASES)('RR-2: "%s" as a user tool name is refused (%s)', (name, format) => {
      const roles = inFormat(format, { admin: { tools: '*' } });
      expect(() => snapshotRoleConfig(roles, [name, 'toolA'], ENFORCE)).toThrow(
        `MCPack: ${JSON.stringify(name)} is used as a tool name, but it is the name of an Object.prototype member`,
      );
    });

    it.each(CASES)('RR-2: "%s" never throws during resolution (%s)', (name, format) => {
      // Built directly, skipping the snapshot: as a role, a tools entry, an
      // inherits entry, a session role and a tool name.
      const roles = inFormat(format, [
        [name, { tools: ['toolA'] }],
        ['tools_holder', { tools: [name] }],
        ['child', { inherits: [name], tools: ['toolB'] }],
      ]);
      const index = makeIndex([name, 'toolA', 'toolB']);
      for (const role of [name, 'tools_holder', 'child', 'unknown']) {
        expect(() => resolveRoleAccess(role, roles, index)).not.toThrow();
        for (const tool of [name, 'toolA', 'toolB']) {
          expect(() => isToolAllowed(tool, role, roles)).not.toThrow();
        }
      }
      expect(resolveRoleAccess('child', roles, index).map((e) => e.name).sort()).toEqual(['toolA', 'toolB']);
      expect(isToolAllowed('toolA', 'unknown', roles)).toBe(false);
    });
  });

  describe('RR-3: no roles is refused in enforce mode unless allowAll: true', () => {
    it('RR-3: omitted roles are refused', () => {
      expect(() => snapshotRoleConfig(undefined, ['toolA'], ENFORCE)).toThrow(
        'MCPack: config.roles is missing, so no caller could see any tool. ' +
          "Define at least one role (a role whose tools are '*' sees every tool), " +
          'or set allowAll: true to let every caller see every tool.',
      );
    });

    it('RR-3: an empty roles object is refused', () => {
      expect(() => snapshotRoleConfig({}, ['toolA'], ENFORCE)).toThrow(
        'MCPack: config.roles is empty, so no caller could see any tool.',
      );
    });

    it('RR-3: allowAll: false is the same as leaving it out', () => {
      expect(() => snapshotRoleConfig(undefined, ['toolA'], { mode: 'enforce', allowAll: false })).toThrow(
        'MCPack: config.roles is missing',
      );
      expect(() => snapshotRoleConfig({}, ['toolA'], { mode: 'enforce', allowAll: false })).toThrow(
        'MCPack: config.roles is empty',
      );
    });

    it('RR-3: omitted or empty roles are accepted with allowAll: true, and every tool is visible', () => {
      const index = makeIndex(['toolA', 'toolB']);
      for (const roles of [undefined, {}]) {
        const snapshot = snapshotRoleConfig(roles, ['toolA', 'toolB'], { mode: 'enforce', allowAll: true });
        expect(snapshot).toBeUndefined();
        expect(resolveRoleAccess(undefined, snapshot, index)).toHaveLength(2);
        expect(isToolAllowed('toolB', undefined, snapshot)).toBe(true);
      }
    });

    it.each(FORMATS)('RR-3 (%s): allowAll: true together with roles is refused as ambiguous', (format) => {
      const roles = inFormat(format, { admin: { tools: '*' } });
      expect(() => snapshotRoleConfig(roles, ['toolA'], { mode: 'enforce', allowAll: true })).toThrow(
        'MCPack: config.allowAll is true, but config.roles also defines roles, so which one applies is ambiguous.',
      );
    });

    it('RR-3: watch mode gets the enforce-mode rule until Phase 21 defines it', () => {
      expect(() => snapshotRoleConfig(undefined, ['toolA'], { mode: 'watch' })).toThrow(
        'MCPack: config.roles is missing',
      );
    });

    it.each([
      ['null', null, 'null. A YAML "roles:" key whose entries are all commented out loads as null.'],
      ['false', false, 'boolean false.'],
      ["'admin'", 'admin', 'the string "admin".'],
      ['[]', [], 'an array.'],
      ['a function', () => ({ admin: '*' }), 'a function.'],
    ])('RR-3: roles = %s is refused, with or without allowAll', (_label, value, described) => {
      for (const allowAll of [false, true]) {
        expect(() => snapshotRoleConfig(value as unknown as RoleConfig, ['toolA'], { mode: 'enforce', allowAll })).toThrow(
          `MCPack: config.roles must be an object of role definitions, but it is ${described}`,
        );
      }
    });
  });

  describe('RR-4: inheritance cycles and unknown parents are refused', () => {
    it.each(FORMATS)('RR-4 (%s): a two-role cycle is refused, naming both roles', (format) => {
      const roles = inFormat(format, {
        a: { inherits: ['b'], tools: ['toolA'] },
        b: { inherits: ['a'], tools: ['toolB'] },
      });
      expect(() => snapshotRoleConfig(roles, ['toolA', 'toolB'], ENFORCE)).toThrow(
        'MCPack: roles "a" -> "b" -> "a" form an inheritance cycle.',
      );
    });

    it.each(FORMATS)('RR-4 (%s): a self-cycle is refused', (format) => {
      const roles = inFormat(format, { a: { inherits: ['a'], tools: ['toolA'] } });
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        'MCPack: roles "a" -> "a" form an inheritance cycle.',
      );
    });

    it.each(FORMATS)('RR-4 (%s): a cycle reached through another role names only the roles on it', (format) => {
      const roles = inFormat(format, {
        top: { inherits: ['x'], tools: [] },
        x: { inherits: ['y'], tools: ['toolA'] },
        y: { inherits: ['z'], tools: [] },
        z: { inherits: ['x'], tools: [] },
      });
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        'MCPack: roles "x" -> "y" -> "z" -> "x" form an inheritance cycle.',
      );
    });

    it.each(FORMATS)('RR-4 (%s): two paths to the same parent are not a cycle', (format) => {
      const roles = inFormat(format, {
        top: { inherits: ['left', 'right'], tools: [] },
        left: { inherits: ['base'], tools: ['toolL'] },
        right: { inherits: ['base'], tools: ['toolR'] },
        base: { tools: ['toolB'] },
      });
      const snapshot = snapshotRoleConfig(roles, ['toolL', 'toolR', 'toolB', 'toolX'], ENFORCE)!;
      const index = makeIndex(['toolL', 'toolR', 'toolB', 'toolX']);
      expect(resolveRoleAccess('top', snapshot, index).map((e) => e.name).sort()).toEqual(['toolB', 'toolL', 'toolR']);
    });

    it('RR-4 (v2): an inherits entry naming an unknown role is refused', () => {
      const roles = inFormat('v2', { reader: { inherits: ['ghost'], tools: ['toolA'] } });
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        'MCPack: role "reader" inherits "ghost", which is not a role. Define role "ghost", or remove it from inherits.',
      );
    });

    it('RR-4 (v1): an unknown name in a v1 list is a tool name, never a parent', () => {
      const roles = inFormat('v1', { reader: { tools: ['ghost', 'toolA'] } });
      const snapshot = snapshotRoleConfig(roles, ['toolA'], ENFORCE)!;
      expect(snapshot.reader).toEqual({ inherits: [], tools: ['ghost', 'toolA'] });
    });

    it.each(FORMATS)('RR-4 (%s): resolution keeps its cycle backstop for a config that skips the snapshot', (format) => {
      const roles = inFormat(format, {
        a: { inherits: ['b'], tools: ['toolA'] },
        b: { inherits: ['a'], tools: ['toolB'] },
      });
      const index = makeIndex(['toolA', 'toolB', 'toolC']);
      expect(resolveRoleAccess('a', roles, index).map((e) => e.name).sort()).toEqual(['toolA', 'toolB']);
      expect(isToolAllowed('toolC', 'b', roles)).toBe(false);
    });
  });

  describe('RR-4: deep inheritance chains are checked and resolved without recursion (QA L-1)', () => {
    const DEPTHS = [3_000, 100_000];
    const CHAIN_TOOLS = ['t0', 't1', 't2', 't3', 't4', 'deepest'];

    /** r0 inherits r1, which inherits r2, … down to the deepest role, the only one granting 'deepest'. */
    function chain(format: Format, depth: number): RoleConfig {
      const spec: Record<string, RoleSpec> = {};
      for (let i = 0; i < depth; i++) {
        spec[`r${i}`] = i + 1 < depth ? { inherits: [`r${i + 1}`], tools: [`t${i % 5}`] } : { tools: ['deepest'] };
      }
      return inFormat(format, spec);
    }

    /** What r0 and the deepest role resolve to. */
    function resolveEnds(roles: RoleConfig, depth: number) {
      const index = makeIndex([...CHAIN_TOOLS, 'unlisted']);
      return {
        top: resolveRoleAccess('r0', roles, index).map((e) => e.name),
        topCalls: ['deepest', 't0', 'unlisted'].map((tool) => isToolAllowed(tool, 'r0', roles)),
        bottom: resolveRoleAccess(`r${depth - 1}`, roles, index).map((e) => e.name),
      };
    }
    const EXPECTED = { top: CHAIN_TOOLS, topCalls: [true, true, false], bottom: ['deepest'] };

    for (const depth of DEPTHS) {
      it.each(FORMATS)(`L-1 (%s): a ${depth.toLocaleString('en-US')}-level chain is accepted and resolves to every tool on it`, (format) => {
        const snapshot = snapshotRoleConfig(chain(format, depth), CHAIN_TOOLS, ENFORCE)!;
        expect(resolveEnds(snapshot, depth)).toEqual(EXPECTED);
      });

      it(`L-1 (v1): a ${depth.toLocaleString('en-US')}-level chain resolves through the ENFORCE snapshot and on the raw v1 config`, () => {
        const snapshot = snapshotRoleConfig(chain('v1', depth), CHAIN_TOOLS, ENFORCE)!;
        expect(resolveEnds(snapshot, depth)).toEqual(EXPECTED);
        // And on the raw config, which resolution also accepts.
        expect(resolveEnds(chain('v1', depth), depth)).toEqual(EXPECTED);
      });

      it.each(FORMATS)(`L-1 (%s): a cycle closing a ${depth.toLocaleString('en-US')}-level chain is refused with an MCPack error naming every role on it`, (format) => {
        const roles = chain(format, depth) as Record<string, unknown>;
        const last = `r${depth - 1}`;
        roles[last] = format === 'v2' ? { inherits: ['r0'], tools: ['deepest'] } : ['r0', 'deepest'];
        let message = '';
        try {
          snapshotRoleConfig(roles as RoleConfig, CHAIN_TOOLS, ENFORCE);
        } catch (error) {
          expect(error).not.toBeInstanceOf(RangeError);
          message = (error as Error).message;
        }
        expect(message.startsWith('MCPack: roles "r0" -> "r1" -> "r2" -> ')).toBe(true);
        expect(message.endsWith(`-> ${JSON.stringify(last)} -> "r0" form an inheritance cycle. Remove one of these inherits entries.`)).toBe(true);
        expect(message.split(' -> ')).toHaveLength(depth + 1);
      });

      it(`L-1 (v2): an unknown parent at the bottom of a ${depth.toLocaleString('en-US')}-level chain is refused`, () => {
        const roles = chain('v2', depth) as Record<string, unknown>;
        roles[`r${depth - 1}`] = { inherits: ['ghost'], tools: ['deepest'] };
        expect(() => snapshotRoleConfig(roles as RoleConfig, CHAIN_TOOLS, ENFORCE)).toThrow(
          `MCPack: role "r${depth - 1}" inherits "ghost", which is not a role.`,
        );
      });
    }

    it.each(FORMATS)('L-1 (%s): inside an async call that already uses stack, a 100,000-level chain still validates and resolves', async (format) => {
      const roles = chain(format, 100_000);
      await Promise.resolve();
      // Use up stack first, as a request handler several calls deep would.
      const nested = (depth: number): ReturnType<typeof resolveEnds> =>
        depth === 0 ? resolveEnds(snapshotRoleConfig(roles, CHAIN_TOOLS, ENFORCE)!, 100_000) : nested(depth - 1);
      expect(await Promise.resolve().then(() => nested(2_000))).toEqual(EXPECTED);
    });
  });

  describe('role names are at most 64 UTF-8 bytes', () => {
    it.each(FORMATS)('a 64-byte role name is accepted and a 65-byte one refused (%s)', (format) => {
      const ok = 'r'.repeat(64);
      const long = 'r'.repeat(65);
      expect(() => snapshotRoleConfig(inFormat(format, { [ok]: { tools: '*' } }), ['toolA'], ENFORCE)).not.toThrow();
      expect(() => snapshotRoleConfig(inFormat(format, { [long]: { tools: '*' } }), ['toolA'], ENFORCE)).toThrow(
        `MCPack: role name "${long}" is 65 bytes long; role names are at most 64 bytes (UTF-8).`,
      );
    });

    it('counts bytes, not characters', () => {
      const ok = '€'.repeat(21); // 63 bytes
      const long = '€'.repeat(22); // 22 characters, 66 bytes
      expect(() => snapshotRoleConfig({ [ok]: { tools: '*' } }, ['toolA'], ENFORCE)).not.toThrow();
      expect(() => snapshotRoleConfig({ [long]: { tools: '*' } }, ['toolA'], ENFORCE)).toThrow('is 66 bytes long');
    });
  });

  describe('v1 lists are converted at startup with one deprecation warning', () => {
    it('converts every v1 list and "*", and warns exactly once per snapshot', () => {
      const roles: RoleConfig = { admin: '*', editor: ['viewer', 'toolB'], viewer: ['toolA'] };
      const snapshot = snapshotRoleConfig(roles, ['toolA', 'toolB'], ENFORCE)!;

      expect({ ...snapshot }).toEqual({
        admin: { inherits: [], tools: '*' },
        editor: { inherits: ['viewer'], tools: ['toolB'] },
        viewer: { inherits: [], tools: ['toolA'] },
      });
      expect(v1Warnings()).toEqual([
        'MCPack: 2 role(s) use the v1 list format; write { inherits, tools } instead. v1 lists are converted at startup.',
      ]);

      snapshotRoleConfig({ viewer: ['toolA'] }, ['toolA'], ENFORCE);
      expect(v1Warnings()).toHaveLength(2);
      expect(v1Warnings()[1]).toContain('MCPack: 1 role(s) use the v1 list format');
    });

    it('does not warn for v2 entries or "*"', () => {
      snapshotRoleConfig({ admin: '*', viewer: { tools: ['toolA'] } }, ['toolA'], ENFORCE);
      expect(v1Warnings()).toEqual([]);
    });

    it('does not warn when the snapshot is refused', () => {
      expect(() => snapshotRoleConfig({ a: ['a'] }, ['toolA'], ENFORCE)).toThrow('inheritance cycle');
      expect(v1Warnings()).toEqual([]);
    });

    it('converted and v2 roles resolve alike', () => {
      const index = makeIndex(['toolA', 'toolB', 'toolC']);
      for (const format of FORMATS) {
        const roles = inFormat(format, {
          admin: { tools: '*' },
          editor: { inherits: ['viewer'], tools: ['toolB'] },
          viewer: { tools: ['toolA'] },
          lead: { inherits: ['admin'], tools: [] },
        });
        const snapshot = snapshotRoleConfig(roles, ['toolA', 'toolB', 'toolC'], ENFORCE)!;
        expect(resolveRoleAccess('editor', snapshot, index).map((e) => e.name).sort()).toEqual(['toolA', 'toolB']);
        expect(resolveRoleAccess('lead', snapshot, index)).toHaveLength(3);
        expect(isToolAllowed('toolC', 'viewer', snapshot)).toBe(false);
        expect(isToolAllowed('toolC', 'lead', snapshot)).toBe(true);
        expect(resolveRoleAccess(undefined, snapshot, index)).toEqual([]);
        expect(resolveRoleAccess('nobody', snapshot, index)).toEqual([]);
      }
    });

    it('the near-collision warning still applies', () => {
      snapshotRoleConfig({ Billing: { tools: ['list_invoices'] } }, ['billing', 'list_invoices'], ENFORCE);
      expect(warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toEqual([
        expect.stringContaining('role "Billing" and tool "billing" differ only in letter case or Unicode form'),
      ]);
    });
  });

  describe('the v2 snapshot is a frozen, prototype-free copy', () => {
    it('freezes the map, every entry and every list', () => {
      const shared = ['toolA'];
      const source: RoleConfig = { viewer: { tools: shared }, editor: { inherits: ['viewer'], tools: ['toolB'] } };
      const snapshot = snapshotRoleConfig(source, ['toolA', 'toolB'], ENFORCE)!;

      expect(Object.getPrototypeOf(snapshot)).toBeNull();
      expect(Object.isFrozen(snapshot)).toBe(true);
      for (const name of ['viewer', 'editor']) {
        const entry = snapshot[name] as { inherits: string[]; tools: string[] };
        expect(Object.isFrozen(entry)).toBe(true);
        expect(Object.isFrozen(entry.inherits)).toBe(true);
        expect(Object.isFrozen(entry.tools)).toBe(true);
      }
      expect((snapshot.viewer as { tools: string[] }).tools).not.toBe(shared);
    });

    it('is not affected by later changes to the source', () => {
      const shared = ['toolA'];
      const source: Record<string, { inherits?: string[]; tools: string[] | '*' }> = {
        viewer: { tools: shared },
        support: { inherits: [], tools: shared },
      };
      const snapshot = snapshotRoleConfig(source, ['toolA', 'toolB', 'toolC'], ENFORCE)!;

      shared.push('toolB');
      source.support!.inherits!.push('admin');
      source.viewer!.tools = '*';
      (source as RoleConfig).admin = '*';

      expect(Object.keys(snapshot)).toEqual(['viewer', 'support']);
      expect(isToolAllowed('toolB', 'support', snapshot)).toBe(false);
      expect(isToolAllowed('toolC', 'viewer', snapshot)).toBe(false);
    });

    it('copies own keys only', () => {
      const source = Object.create({ inherited: { tools: '*' } }) as RoleConfig;
      source.viewer = { tools: ['toolA'] };
      const snapshot = snapshotRoleConfig(source, ['toolA'], ENFORCE)!;

      expect(Object.keys(snapshot)).toEqual(['viewer']);
      expect(isToolAllowed('toolA', 'inherited', snapshot)).toBe(false);
    });

    it('reads an entry\'s inherits and tools as own properties only', () => {
      const entry = Object.create({ inherits: ['admin'] }) as { tools: string[] };
      entry.tools = ['toolA'];
      const snapshot = snapshotRoleConfig({ admin: '*', viewer: entry }, ['toolA', 'toolB'], ENFORCE)!;

      expect(snapshot.viewer).toEqual({ inherits: [], tools: ['toolA'] });
      expect(isToolAllowed('toolB', 'viewer', snapshot)).toBe(false);
    });
  });

  describe('v2 entry values', () => {
    const WHOLE = "'*', an array of tool and role names, or { inherits, tools }";

    it.each([
      ["''", '', 'the string ""'],
      ["'so'", 'so', 'the string "so"'],
      ['null', null, 'null'],
      ['undefined', undefined, 'undefined'],
      ['1', 1, 'number 1'],
      ['true', true, 'boolean true'],
      ["['toolA', 1]", ['toolA', 1], 'an array whose entry 1 is number 1'],
      ["[, 'toolA']", [, 'toolA'], 'an array whose entry 0 is undefined'],
    ])('refuses viewer = %s', (_label, value, described) => {
      const roles = { viewer: value, admin: '*' } as unknown as RoleConfig;
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: role "viewer" must be ${WHOLE}, but it is ${described}.`,
      );
    });

    describe('QA W4-L1: a hole in a list is refused even when Object.prototype[0] is polluted', () => {
      /** Run `check` with `Object.prototype[0] = value`, as a polluted process would have it; always restored. */
      function withPollutedIndexZero(value: string, check: () => void): void {
        (Object.prototype as Record<string, unknown>)[0] = value;
        try {
          check();
        } finally {
          delete (Object.prototype as Record<string, unknown>)[0];
        }
        expect(Object.hasOwn(Object.prototype, 0)).toBe(false);
      }

      it("W4-L1: a v1 list [<hole>, 'list'] does not inherit the polluted role name", () => {
        const roles = { admin: { tools: '*' }, viewer: [, 'list'] } as unknown as RoleConfig;
        withPollutedIndexZero('admin', () => {
          expect(() => snapshotRoleConfig(roles, ['list', 'delete'], ENFORCE)).toThrow(
            `MCPack: role "viewer" must be ${WHOLE}, but it is an array whose entry 0 is undefined.`,
          );
        });
      });

      it('W4-L1: a v2 inherits list with a hole is refused', () => {
        const roles = { admin: '*', viewer: { inherits: new Array(1), tools: ['list'] } } as unknown as RoleConfig;
        withPollutedIndexZero('admin', () => {
          expect(() => snapshotRoleConfig(roles, ['list', 'delete'], ENFORCE)).toThrow(
            'MCPack: role "viewer" inherits must be an array of role names, but it is an array whose entry 0 is undefined.',
          );
        });
      });

      it('W4-L1: a v2 tools list with a hole is refused', () => {
        const roles = { viewer: { tools: [, 'list'] } } as unknown as RoleConfig;
        withPollutedIndexZero('delete', () => {
          expect(() => snapshotRoleConfig(roles, ['list', 'delete'], ENFORCE)).toThrow(
            `MCPack: role "viewer" tools must be '*' or an array of tool names, but it is an array whose entry 0 is undefined.`,
          );
        });
      });

      it('W4-L1: a dense list is unaffected by the pollution', () => {
        withPollutedIndexZero('admin', () => {
          const snapshot = snapshotRoleConfig({ admin: { tools: '*' }, viewer: ['list'] }, ['list', 'delete'], ENFORCE)!;
          expect(snapshot.viewer).toEqual({ inherits: [], tools: ['list'] });
          expect(isToolAllowed('delete', 'viewer', snapshot)).toBe(false);
        });
      });
    });

    it('refuses an entry without tools', () => {
      expect(() => snapshotRoleConfig({ viewer: { inherits: [] } as unknown as RoleConfig[string] }, ['toolA'], ENFORCE)).toThrow(
        'MCPack: role "viewer" has no tools. Set tools to \'*\', to an array of tool names, or to [] for a role that only inherits.',
      );
    });

    it('refuses an unknown key, such as a misspelt inherits', () => {
      const roles = { admin: '*', viewer: { inherit: ['admin'], tools: [] } } as unknown as RoleConfig;
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        'MCPack: role "viewer" has the unknown key "inherit"; a role entry has only "inherits" and "tools".',
      );
    });

    it.each([
      ["'all'", 'all', 'the string "all"'],
      ['null', null, 'null'],
      ['{}', {}, 'an object'],
      ["['toolA', 2]", ['toolA', 2], 'an array whose entry 1 is number 2'],
    ])('refuses tools = %s', (_label, tools, described) => {
      const roles = { viewer: { tools } } as unknown as RoleConfig;
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: role "viewer" tools must be '*' or an array of tool names, but it is ${described}.`,
      );
    });

    it.each([
      ["'admin'", 'admin', 'the string "admin"'],
      ['null', null, 'null'],
      ['[1]', [1], 'an array whose entry 0 is number 1'],
    ])('refuses inherits = %s', (_label, inherits, described) => {
      const roles = { admin: '*', viewer: { inherits, tools: [] } } as unknown as RoleConfig;
      expect(() => snapshotRoleConfig(roles, ['toolA'], ENFORCE)).toThrow(
        `MCPack: role "viewer" inherits must be an array of role names, but it is ${described}.`,
      );
    });

    it('accepts an inherits key set to undefined, as if it were left out', () => {
      const snapshot = snapshotRoleConfig({ viewer: { inherits: undefined, tools: ['toolA'] } }, ['toolA'], ENFORCE)!;
      expect(snapshot.viewer).toEqual({ inherits: [], tools: ['toolA'] });
    });

    it('a malformed entry that reaches resolution allows nothing it does not name', () => {
      // Built directly, skipping the snapshot.
      const roles = {
        empty: {},
        odd: { tools: 'so', inherits: 'admin' },
        admin: '*',
      } as unknown as RoleConfig;
      expect(isToolAllowed('toolA', 'empty', roles)).toBe(false);
      expect(isToolAllowed('toolA', 'odd', roles)).toBe(false);
      expect(resolveRoleAccess('odd', roles, makeIndex(['toolA', 's']))).toEqual([]);
    });
  });

  describe('snapshotRoleConfig has no v1.1.1 path any more (17-23)', () => {
    it('refuses what the v1.1.1 path accepted, and converts v1 lists with the deprecation warning', () => {
      expect(() => snapshotRoleConfig(undefined, ['toolA'], ENFORCE)).toThrow('MCPack: config.roles is missing');
      expect(() => snapshotRoleConfig({ a: ['b'], b: ['a'] }, ['toolA'], ENFORCE)).toThrow(
        'MCPack: roles "a" -> "b" -> "a" form an inheritance cycle.',
      );
      expect(() =>
        snapshotRoleConfig(JSON.parse('{"constructor": ["toolA"]}') as RoleConfig, ['toolA', 'valueOf'], ENFORCE),
      ).toThrow('MCPack: "constructor" is used as a role name');
      expect(v1Warnings()).toEqual([]);

      const converted = snapshotRoleConfig({ viewer: ['toolA'] }, ['toolA'], ENFORCE)!;
      expect(converted.viewer).toEqual({ inherits: [], tools: ['toolA'] });
      expect(v1Warnings()).toHaveLength(1);
    });

    it('a caller that leaves options out gets an error, never a fallback', () => {
      const noOptions = undefined as never;
      expect(() => snapshotRoleConfig(undefined, ['toolA'], noOptions)).toThrow();
      expect(() => snapshotRoleConfig({ a: ['b'], b: ['a'] }, ['toolA'], noOptions)).toThrow();
    });
  });
});

describe('describeValue', () => {
  it.each([
    [null, 'null'],
    [undefined, 'undefined'],
    [[], 'an array'],
    [{}, 'an object'],
    [() => 1, 'a function'],
    ['x', 'the string "x"'],
    [1, 'number 1'],
    [false, 'boolean false'],
  ])('describes %s as %s', (value, described) => {
    expect(describeValue(value)).toBe(described);
  });
});
