import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from './config.mjs';

const COMMAND_TOOLS = new Set([
  'run_command',
  'Bash',
  'shell',
  'code_execution',
  'execute_command',
  'run_terminal_cmd',
]);

const WRITE_FILE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'Write',
  'create_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'Edit',
  'replace',
  'apply_patch',
]);

const DELETE_FILE_TOOLS = new Set([
  'delete_file',
  'remove_file',
]);

const READ_FILE_TOOLS = new Set([
  'read_file',
  'view_file',
  'Read',
  'list_dir',
  'find_by_name',
  'grep_search',
]);

const SAFE_SYSTEM_BIN_PREFIXES = [
  '/usr/bin/',
  '/bin/',
  '/usr/sbin/',
  '/sbin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
  '/dev/null',
  '/dev/stdout',
  '/dev/stderr',
];

function resolveCanonical(p, baseDir = process.cwd()) {
  if (!p || typeof p !== 'string') return '';
  const expanded = p.startsWith('~/') || p === '~'
    ? path.join(os.homedir(), p.slice(1))
    : p;
  const resolved = path.resolve(baseDir, expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    // If file doesn't exist yet, resolve existing ancestor to normalize /var -> /private/var on macOS
    let current = resolved;
    const tail = [];
    while (current !== path.dirname(current)) {
      if (fs.existsSync(current)) {
        try {
          return path.join(fs.realpathSync(current), ...tail.reverse());
        } catch {
          break;
        }
      }
      tail.push(path.basename(current));
      current = path.dirname(current);
    }
    return resolved;
  }
}

export function isPathInside(targetPath, rootPath, baseDir = process.cwd()) {
  if (!targetPath || !rootPath) return false;
  const target = resolveCanonical(targetPath, baseDir);
  const root = resolveCanonical(rootPath, baseDir);
  if (target === root) return true;
  return target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export function normalizePayload(raw) {
  const payload = raw && typeof raw === 'object' ? raw : {};
  const toolCall = payload.toolCall ?? payload.tool_call ?? {};
  const toolName = String(toolCall.name ?? payload.tool_name ?? '').trim();

  let args = toolCall.args ?? toolCall.arguments ?? payload.tool_input ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      args = { raw: args };
    }
  }
  if (!args || typeof args !== 'object') args = {};

  const cwdFallback = process.cwd() && process.cwd() !== path.sep ? [process.cwd()] : [];
  const workspacePaths = Array.isArray(payload.workspacePaths)
    ? payload.workspacePaths
    : Array.isArray(payload.workspace_paths)
      ? payload.workspace_paths
      : payload.cwd
        ? [payload.cwd]
        : cwdFallback;

  const artifactDirectoryPath = String(
    payload.artifactDirectoryPath ?? payload.artifact_directory_path ?? ''
  ).trim();

  const conversationId = String(
    payload.conversationId ?? payload.conversation_id ?? payload.session_id ?? ''
  ).trim();

  return {
    conversationId,
    workspacePaths,
    artifactDirectoryPath,
    toolName,
    args,
    stepIdx: payload.stepIdx ?? payload.step_idx ?? null,
    modelName: payload.modelName ?? payload.model_name ?? '',
  };
}

function getAllowedRoots(norm) {
  const roots = [
    ...norm.workspacePaths,
    '/tmp',
    '/private/tmp',
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain'),
  ];
  if (norm.artifactDirectoryPath) {
    roots.push(norm.artifactDirectoryPath);
  }
  return roots.filter(Boolean);
}

function isProtectedTgSyncSecret(targetPath, rootDir = ROOT_DIR) {
  const resolved = resolveCanonical(targetPath);
  const tgEnv = resolveCanonical(path.join(rootDir, '.env'));
  const tgState = resolveCanonical(path.join(rootDir, '.state'));
  const tgLocal = resolveCanonical(path.join(rootDir, 'config.local.json'));
  return (
    resolved === tgEnv ||
    resolved === tgLocal ||
    isPathInside(resolved, tgState)
  );
}

function matchesSensitiveFile(targetPath, patterns) {
  const normalized = targetPath.replace(/\\/g, '/');
  for (const pat of patterns) {
    try {
      const re = new RegExp(pat, 'i');
      if (re.test(normalized)) return true;
    } catch {
      // Ignore invalid user regex
    }
  }
  return false;
}

/**
 * Extracts a safe command prefix (e.g. "npm install" or "git push") ONLY if the
 * command has no shell chaining, redirection, subshells, or variable expansion.
 */
export function extractSafeCommandPrefix(commandLine, neverGrantBinaries = []) {
  const trimmed = String(commandLine ?? '').trim();
  if (!trimmed) return null;

  // Disallow compound commands, pipes, subshells, env expansions, redirections, newlines
  if (/[;&|`$><\n\r()]/.test(trimmed)) return null;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const baseBin = path.basename(tokens[0]);
  const blocked = new Set(neverGrantBinaries.map((b) => b.toLowerCase()));
  if (blocked.has(baseBin.toLowerCase())) return null;

  // For interpreter binaries (node, python3, etc.), do not suggest broad binary prefix grants
  if (/^(node|python3?|ruby|perl|php|npx|bunx)$/i.test(baseBin)) {
    if (tokens.length >= 2 && !tokens[1].startsWith('-')) {
      return `${tokens[0]} ${tokens[1]}`;
    }
    return null;
  }

  if (tokens.length >= 2 && /^[a-zA-Z0-9][\w:-]*$/.test(tokens[1])) {
    return `${baseBin} ${tokens[1]}`;
  }
  return baseBin;
}

function matchesCommandPrefix(commandLine, allowedPrefix) {
  const trimmed = String(commandLine ?? '').trim();
  if (!trimmed || !allowedPrefix) return false;
  if (/[;&|`$><\n\r()]/.test(trimmed)) return false;

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const normalizedCmd = [path.basename(tokens[0]), ...tokens.slice(1)].join(' ');
  return (
    normalizedCmd === allowedPrefix ||
    normalizedCmd.startsWith(`${allowedPrefix} `) ||
    trimmed === allowedPrefix ||
    trimmed.startsWith(`${allowedPrefix} `)
  );
}

function extractCommandReferencedPaths(commandLine) {
  const paths = [];
  const regex = /(?:^|\s)(~\/[^\s"'`;|&()<>]+|\/(?:Users|home|etc|var|Library|opt|root)[^\s"'`;|&()<>]*)/g;
  let match;
  while ((match = regex.exec(commandLine)) !== null) {
    const candidate = match[1];
    if (SAFE_SYSTEM_BIN_PREFIXES.some((p) => candidate.startsWith(p))) continue;
    paths.push(candidate);
  }
  return paths;
}

export function evaluateToolCall(rawPayload, config, grants = { sessions: {}, permanentPrefixes: [], permanentPaths: [] }) {
  const norm = normalizePayload(rawPayload);
  const { toolName, args, conversationId } = norm;

  if (!toolName) {
    return { action: 'pass', decision: 'allow', reasons: [] };
  }

  const baseDir = norm.workspacePaths[0] || process.cwd();
  const allowedRoots = getAllowedRoots(norm);
  const reasons = [];
  let requiresForceAskOnDefer = false;
  let hardSecurityGate = false;

  const sessionGrants = (conversationId && grants.sessions?.[conversationId]) || { prefixes: [], paths: [] };
  const activePrefixes = [
    ...(config.permanentAllowedPrefixes ?? []),
    ...(grants.permanentPrefixes ?? []),
    ...(sessionGrants.prefixes ?? []),
  ];
  const activeGrantedPaths = [
    ...(config.permanentAllowedPaths ?? []),
    ...(grants.permanentPaths ?? []),
    ...(sessionGrants.paths ?? []),
  ];

  // 1. Command execution evaluation
  if (COMMAND_TOOLS.has(toolName)) {
    const commandLine = String(
      args.CommandLine ?? args.command ?? args.cmd ?? args.code ?? ''
    ).trim();
    const bypassSandbox = Boolean(
      args.BypassSandbox ?? args.bypassSandbox ?? args.bypass_sandbox ?? args.dangerouslyDisableSandbox
    );
    const isDaemon = Boolean(args.IsDaemon ?? args.isDaemon ?? args.is_daemon);
    const summary = String(args.toolSummary ?? args.description ?? '').trim();

    if (config.triggers?.unsandboxedCommands !== false && bypassSandbox) {
      reasons.push({
        code: 'unsandboxed_command',
        label: '🔓 Unsandboxed command (BypassSandbox: true — network/host access)',
      });
    }

    if (config.triggers?.daemonCommands && isDaemon) {
      reasons.push({
        code: 'daemon_command',
        label: '♾ Background daemon process (IsDaemon: true)',
      });
    }

    if (config.triggers?.riskyCommands !== false && commandLine) {
      for (const rule of config.riskyCommandPatterns ?? []) {
        try {
          const re = new RegExp(rule.pattern);
          if (re.test(commandLine)) {
            reasons.push({
              code: 'risky_command',
              label: `⚠️ ${rule.label}`,
            });
            requiresForceAskOnDefer = true;
            hardSecurityGate = true;
          }
        } catch {
          // Ignore invalid pattern
        }
      }
    }

    // Check referenced paths for TgSync secrets, hooks.json, or outside-workspace access
    const refPaths = extractCommandReferencedPaths(commandLine);
    for (const ref of refPaths) {
      if (isProtectedTgSyncSecret(ref, config.rootDir)) {
        reasons.push({
          code: 'tgsync_secret',
          label: `🔐 Accesses TgSync credentials/state (${ref})`,
        });
        requiresForceAskOnDefer = true;
        hardSecurityGate = true;
      } else if (matchesSensitiveFile(ref, config.sensitiveFilePatterns ?? [])) {
        reasons.push({
          code: 'sensitive_path_in_command',
          label: `🔐 Command references sensitive file (${ref})`,
        });
        requiresForceAskOnDefer = true;
        hardSecurityGate = true;
      } else if (
        config.triggers?.outsideWorkspaceCommands !== false &&
        norm.workspacePaths.length > 0 &&
        !allowedRoots.some((root) => isPathInside(ref, root))
      ) {
        const coveredByPathGrant = activeGrantedPaths.some((gp) => isPathInside(ref, gp));
        if (!coveredByPathGrant) {
          reasons.push({
            code: 'outside_workspace_command',
            label: `📂 Command references path outside workspace (${ref})`,
          });
          requiresForceAskOnDefer = true;
        }
      }
    }

    if (reasons.length === 0) {
      return { action: 'pass', decision: 'allow', reasons: [] };
    }

    // Check if covered by an active command prefix grant (only when not a hard security gate)
    if (!hardSecurityGate && activePrefixes.some((pref) => matchesCommandPrefix(commandLine, pref))) {
      return {
        action: 'auto_approve',
        decision: 'auto_approve',
        reasons,
      };
    }

    const suggestedPrefix = !hardSecurityGate
      ? extractSafeCommandPrefix(commandLine, config.neverGrantCommandBinaries ?? [])
      : null;

    return {
      action: 'confirm',
      reasons,
      deferDecision: requiresForceAskOnDefer ? 'force_ask' : 'allow',
      details: {
        kind: 'command',
        toolName,
        summary,
        commandLine,
        bypassSandbox,
        isDaemon,
        workspacePaths: norm.workspacePaths,
        conversationId,
      },
      grantSuggestion: suggestedPrefix
        ? { type: 'prefix', scope: 'session', value: suggestedPrefix, buttonLabel: `🔓 Allow "${suggestedPrefix}" (Session)` }
        : null,
    };
  }

  // 2. File Read / Write / Edit / Delete evaluation
  if (
    WRITE_FILE_TOOLS.has(toolName) ||
    DELETE_FILE_TOOLS.has(toolName) ||
    READ_FILE_TOOLS.has(toolName)
  ) {
    const isWrite = WRITE_FILE_TOOLS.has(toolName);
    const isDelete = DELETE_FILE_TOOLS.has(toolName);
    const isRead = READ_FILE_TOOLS.has(toolName);

    const targetPath = String(
      args.Path ??
      args.TargetFile ??
      args.AbsolutePath ??
      args.file_path ??
      args.DirectoryPath ??
      args.SearchPath ??
      ''
    ).trim();

    if (targetPath) {
      if (isProtectedTgSyncSecret(targetPath, config.rootDir)) {
        reasons.push({
          code: 'tgsync_secret',
          label: '🔐 Accesses TgSync credentials or state file',
        });
        requiresForceAskOnDefer = true;
        hardSecurityGate = true;
      }

      if (config.triggers?.sensitiveFiles !== false && matchesSensitiveFile(targetPath, config.sensitiveFilePatterns ?? [])) {
        // Reading .env or editing hooks.json / keys
        reasons.push({
          code: 'sensitive_file',
          label: `🔐 Sensitive file ${isRead ? 'read' : 'modification'} (${path.basename(targetPath)})`,
        });
        requiresForceAskOnDefer = true;
        hardSecurityGate = true;
      }

      const effectiveRoots = isRead
        ? [
            ...allowedRoots,
            path.join(os.homedir(), '.gemini', 'antigravity', 'builtin'),
            path.join(os.homedir(), '.gemini', 'antigravity-cli', 'builtin'),
          ]
        : allowedRoots;

      if (norm.workspacePaths.length > 0 && !effectiveRoots.some((root) => isPathInside(targetPath, root, baseDir))) {
        const shouldCheckOutside = isRead
          ? config.triggers?.outsideWorkspaceReads !== false
          : config.triggers?.outsideWorkspaceFiles !== false;

        if (shouldCheckOutside) {
          reasons.push({
            code: 'outside_workspace_file',
            label: `📂 Outside-workspace file ${isRead ? 'read' : isDelete ? 'deletion' : 'modification'}`,
          });
        }
      }
    }

    if (isDelete && config.triggers?.fileDeletions !== false) {
      reasons.push({
        code: 'file_deletion',
        label: '🗑 File deletion',
      });
      requiresForceAskOnDefer = true;
    }

    if (
      isWrite &&
      config.triggers?.artifactFeedbackRequests &&
      args.ArtifactMetadata?.RequestFeedback === true
    ) {
      reasons.push({
        code: 'artifact_feedback',
        label: '📋 Plan / Artifact requesting feedback',
      });
    }

    if (reasons.length === 0) {
      return { action: 'pass', decision: 'allow', reasons: [] };
    }

    if (
      !hardSecurityGate &&
      targetPath &&
      activeGrantedPaths.some((gp) => isPathInside(targetPath, gp, baseDir))
    ) {
      return {
        action: 'auto_approve',
        decision: 'auto_approve',
        reasons,
      };
    }

    const parentDir = targetPath ? path.dirname(resolveCanonical(targetPath, baseDir)) : null;
    const preview = String(args.Replacement ?? args.Content ?? '').slice(0, 600);

    return {
      action: 'confirm',
      reasons,
      deferDecision: requiresForceAskOnDefer ? 'force_ask' : 'allow',
      details: {
        kind: 'file',
        toolName,
        targetPath,
        preview,
        workspacePaths: norm.workspacePaths,
        conversationId,
      },
      grantSuggestion: !hardSecurityGate && parentDir
        ? {
            type: 'path',
            scope: 'session',
            value: parentDir,
            buttonLabel: `🔓 Allow dir "${path.basename(parentDir) || parentDir}" (Session)`,
          }
        : null,
    };
  }

  return { action: 'pass', decision: 'allow', reasons: [] };
}

const DEFAULT_SENSITIVE_FILE_PATTERNS = [
  '(?:^|/)\\.env(?:\\.(?!example$|sample$|template$)[^/]+)?$',
  '\\.(?:pem|key|p12|pfx|keystore)$',
  '(?:^|/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\\.pub)?$',
  '(?:^|/)(?:\\.npmrc|\\.pypirc|\\.netrc|credentials\\.json|service-account[^/]*\\.json)$',
  '(?:^|/)\\.git/config$',
  '(?:^|/)hooks\\.json$',
  '(?:^|/)\\.ssh(?:/|$)',
  '(?:^|/)\\.aws(?:/|$)',
];

const WRITE_FILE_TOOLS_LOWER = new Set(Array.from(WRITE_FILE_TOOLS, (t) => t.toLowerCase()));
const DELETE_FILE_TOOLS_LOWER = new Set(Array.from(DELETE_FILE_TOOLS, (t) => t.toLowerCase()));

export function extractToolTargetPaths(toolCall = {}) {
  const args = toolCall?.args ?? toolCall?.rawInput ?? {};
  const paths = [];
  const push = (val) => {
    let s = String(val ?? '').trim();
    if (s.startsWith('file://')) {
      s = decodeURIComponent(s.slice('file://'.length));
    }
    if (s && !paths.includes(s)) paths.push(s);
  };

  if (args && typeof args === 'object') {
    push(args.Path);
    push(args.TargetFile);
    push(args.AbsolutePath);
    push(args.file_path);
    push(args.filePath);
    push(args.FilePath);
    push(args.path);
  }

  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc === 'object') {
        push(loc.path ?? loc.filePath ?? loc.uri);
      } else if (typeof loc === 'string') {
        push(loc);
      }
    }
  }

  return paths;
}

/**
 * Evaluates whether an ACP `session/request_permission` tool call is eligible
 * for once-per-session workspace file-edit approval (`REQ-ACP-009`).
 *
 * Strictly fail-closed: only non-destructive file-edit tools whose target paths
 * all resolve inside `workspaceCwd` and match neither TgSync secrets nor
 * `sensitiveFilePatterns` are eligible.
 */
export function evaluateSessionEditEligibility(toolCall = {}, { workspaceCwd = '', config = {} } = {}) {
  const kind = String(toolCall?.kind ?? '').trim().toLowerCase();
  const name = String(toolCall?.name ?? '').trim();
  const nameLower = name.toLowerCase();

  if (
    kind === 'delete' ||
    kind === 'move' ||
    DELETE_FILE_TOOLS_LOWER.has(nameLower) ||
    /^(delete|remove|rm)_?file$/i.test(nameLower)
  ) {
    return { eligible: false, reason: 'file_deletion', targetPaths: [] };
  }

  if (
    kind === 'execute' ||
    COMMAND_TOOLS.has(name) ||
    /^(run_command|bash|shell|execute_command)$/i.test(nameLower)
  ) {
    return { eligible: false, reason: 'command_tool', targetPaths: [] };
  }

  const isEditTool =
    kind === 'edit' ||
    WRITE_FILE_TOOLS_LOWER.has(nameLower) ||
    /^(edit_file|write_file|write_to_file|create_file|replace_file_content|multi_replace_file_content|apply_patch)$/i.test(
      nameLower
    );

  if (!isEditTool) {
    return { eligible: false, reason: 'not_edit_tool', targetPaths: [] };
  }

  const targetPaths = extractToolTargetPaths(toolCall);
  if (targetPaths.length === 0) {
    return { eligible: false, reason: 'missing_path', targetPaths: [] };
  }

  if (!workspaceCwd) {
    return { eligible: false, reason: 'no_workspace', targetPaths };
  }

  const sensitivePatterns = Array.isArray(config?.sensitiveFilePatterns)
    ? config.sensitiveFilePatterns
    : DEFAULT_SENSITIVE_FILE_PATTERNS;

  for (const targetPath of targetPaths) {
    if (isProtectedTgSyncSecret(targetPath, config?.rootDir)) {
      return { eligible: false, reason: 'tgsync_secret', targetPaths };
    }
    if (matchesSensitiveFile(targetPath, sensitivePatterns)) {
      return { eligible: false, reason: 'sensitive_file', targetPaths };
    }
    if (!isPathInside(targetPath, workspaceCwd, workspaceCwd)) {
      return { eligible: false, reason: 'outside_workspace', targetPaths };
    }
  }

  return { eligible: true, reason: 'eligible', targetPaths };
}
