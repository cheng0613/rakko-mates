import { RakkoError, type GitProviderKind, type GitRepoVisibility } from '@rakko/contracts';

export interface GitProviderUrls {
  apiBaseUrl: string;
  webBaseUrl: string;
}

export interface GitProviderConnectionTestResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  username?: string;
  namespaceResolved?: string;
  message: string;
}

export interface RemoteRepoResult {
  repoFullName: string;
  webUrl: string;
  cloneUrl: string;
  defaultBranch: string;
  created: boolean;
}

/** Normalizes GitHub / GitHub Enterprise / GitLab.com / Self-Hosted GitLab base URLs. */
export function normalizeGitProviderUrls(kind: GitProviderKind, rawBaseUrl?: string): GitProviderUrls {
  const cleaned = (rawBaseUrl ?? '').trim().replace(/\/+$/, '');
  if (kind === 'github') {
    if (!cleaned || cleaned === 'https://github.com' || cleaned === 'https://api.github.com') {
      return { apiBaseUrl: 'https://api.github.com', webBaseUrl: 'https://github.com' };
    }
    if (cleaned.endsWith('/api/v3')) {
      return { apiBaseUrl: cleaned, webBaseUrl: cleaned.slice(0, -'/api/v3'.length) };
    }
    return { apiBaseUrl: `${cleaned}/api/v3`, webBaseUrl: cleaned };
  }

  // GitLab (gitlab.com or self-hosted GitLab)
  if (!cleaned || cleaned === 'https://gitlab.com' || cleaned === 'https://gitlab.com/api/v4') {
    return { apiBaseUrl: 'https://gitlab.com/api/v4', webBaseUrl: 'https://gitlab.com' };
  }
  if (cleaned.endsWith('/api/v4')) {
    return { apiBaseUrl: cleaned, webBaseUrl: cleaned.slice(0, -'/api/v4'.length) };
  }
  return { apiBaseUrl: `${cleaned}/api/v4`, webBaseUrl: cleaned };
}

function githubHeaders(token: string): Record<string, string> {
  return {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'user-agent': 'rakko-mates-app-hosting',
    'x-github-api-version': '2022-11-28',
  };
}

function gitlabHeaders(token: string): Record<string, string> {
  return {
    accept: 'application/json',
    'content-type': 'application/json',
    'private-token': token,
  };
}

export async function testGitProviderConnection(
  input: {
    kind: GitProviderKind;
    apiBaseUrl: string;
    token: string;
    defaultNamespace?: string;
  },
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<GitProviderConnectionTestResult> {
  const started = Date.now();
  const base = input.apiBaseUrl.replace(/\/+$/, '');
  try {
    if (input.kind === 'github') {
      const userRes = await fetchImpl(`${base}/user`, { headers: githubHeaders(input.token) });
      const latencyMs = Date.now() - started;
      if (!userRes.ok) {
        return { ok: false, status: userRes.status, latencyMs, message: `GitHub 鉴权失败 (HTTP ${userRes.status})` };
      }
      const user = (await userRes.json()) as { login?: string };
      const login = user.login ?? '';
      let namespaceResolved = login;
      if (input.defaultNamespace && input.defaultNamespace.toLowerCase() !== login.toLowerCase()) {
        const orgRes = await fetchImpl(`${base}/orgs/${encodeURIComponent(input.defaultNamespace)}`, {
          headers: githubHeaders(input.token),
        });
        if (!orgRes.ok) {
          return {
            ok: false,
            status: orgRes.status,
            latencyMs: Date.now() - started,
            username: login,
            message: `账号 @${login} 已认证，但无法访问组织 "${input.defaultNamespace}" (HTTP ${orgRes.status})`,
          };
        }
        namespaceResolved = input.defaultNamespace;
      }
      return {
        ok: true,
        status: userRes.status,
        latencyMs: Date.now() - started,
        username: login,
        namespaceResolved,
        message: `GitHub 连通正常 (@${login} · 目标空间 ${namespaceResolved})`,
      };
    }

    // GitLab
    const userRes = await fetchImpl(`${base}/user`, { headers: gitlabHeaders(input.token) });
    const latencyMs = Date.now() - started;
    if (!userRes.ok) {
      return { ok: false, status: userRes.status, latencyMs, message: `GitLab 鉴权失败 (HTTP ${userRes.status})` };
    }
    const user = (await userRes.json()) as { username?: string };
    const username = user.username ?? '';
    let namespaceResolved = username;
    if (input.defaultNamespace && input.defaultNamespace.toLowerCase() !== username.toLowerCase()) {
      const grpRes = await fetchImpl(`${base}/groups/${encodeURIComponent(input.defaultNamespace)}`, {
        headers: gitlabHeaders(input.token),
      });
      if (!grpRes.ok) {
        return {
          ok: false,
          status: grpRes.status,
          latencyMs: Date.now() - started,
          username,
          message: `账号 @${username} 已认证，但无法访问群组 "${input.defaultNamespace}" (HTTP ${grpRes.status})`,
        };
      }
      namespaceResolved = input.defaultNamespace;
    }
    return {
      ok: true,
      status: userRes.status,
      latencyMs: Date.now() - started,
      username,
      namespaceResolved,
      message: `GitLab 连通正常 (@${username} · 目标空间 ${namespaceResolved})`,
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      message: `网络请求失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** Auto-provisions a dedicated repository `<namespace>/<repoName>` on GitHub or GitLab. */
export async function createRemoteRepository(
  input: {
    kind: GitProviderKind;
    apiBaseUrl: string;
    webBaseUrl: string;
    token: string;
    namespace?: string;
    repoName: string;
    description?: string;
    visibility: GitRepoVisibility;
  },
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RemoteRepoResult> {
  const base = input.apiBaseUrl.replace(/\/+$/, '');
  const ns = (input.namespace ?? '').trim();

  if (input.kind === 'github') {
    const userRes = await fetchImpl(`${base}/user`, { headers: githubHeaders(input.token) });
    if (!userRes.ok) {
      throw new RakkoError('UNAUTHORIZED', `GitHub authentication failed (HTTP ${userRes.status})`);
    }
    const user = (await userRes.json()) as { login: string };
    const isPersonal = !ns || ns.toLowerCase() === user.login.toLowerCase();
    const createUrl = isPersonal ? `${base}/user/repos` : `${base}/orgs/${encodeURIComponent(ns)}/repos`;
    const targetOwner = isPersonal ? user.login : ns;

    const createRes = await fetchImpl(createUrl, {
      method: 'POST',
      headers: githubHeaders(input.token),
      body: JSON.stringify({
        name: input.repoName,
        description: input.description ?? '',
        private: input.visibility !== 'public',
        auto_init: false,
      }),
    });

    if (createRes.status === 201 || createRes.status === 200) {
      const repo = (await createRes.json()) as {
        full_name: string;
        html_url: string;
        clone_url: string;
        default_branch?: string;
      };
      return {
        repoFullName: repo.full_name,
        webUrl: repo.html_url,
        cloneUrl: repo.clone_url,
        defaultBranch: repo.default_branch || 'main',
        created: true,
      };
    }

    // If repository already exists, bind cleanly instead of failing hard
    if (createRes.status === 422) {
      const existingRes = await fetchImpl(
        `${base}/repos/${encodeURIComponent(targetOwner)}/${encodeURIComponent(input.repoName)}`,
        { headers: githubHeaders(input.token) },
      );
      if (existingRes.ok) {
        const repo = (await existingRes.json()) as {
          full_name: string;
          html_url: string;
          clone_url: string;
          default_branch?: string;
        };
        return {
          repoFullName: repo.full_name,
          webUrl: repo.html_url,
          cloneUrl: repo.clone_url,
          defaultBranch: repo.default_branch || 'main',
          created: false,
        };
      }
    }

    const errText = await createRes.text().catch(() => '');
    throw new RakkoError(
      'INTERNAL_ERROR',
      `Failed to create GitHub repository "${targetOwner}/${input.repoName}" (HTTP ${createRes.status}): ${errText.slice(0, 200)}`,
    );
  }

  // GitLab (gitlab.com or self-hosted)
  const userRes = await fetchImpl(`${base}/user`, { headers: gitlabHeaders(input.token) });
  if (!userRes.ok) {
    throw new RakkoError('UNAUTHORIZED', `GitLab authentication failed (HTTP ${userRes.status})`);
  }
  const user = (await userRes.json()) as { username: string };
  let namespaceId: number | undefined;
  const targetOwner = ns || user.username;
  if (ns && ns.toLowerCase() !== user.username.toLowerCase()) {
    const grpRes = await fetchImpl(`${base}/groups/${encodeURIComponent(ns)}`, {
      headers: gitlabHeaders(input.token),
    });
    if (!grpRes.ok) {
      throw new RakkoError('NOT_FOUND', `GitLab group namespace "${ns}" not found or inaccessible (HTTP ${grpRes.status})`);
    }
    const grp = (await grpRes.json()) as { id: number };
    namespaceId = grp.id;
  }

  const createRes = await fetchImpl(`${base}/projects`, {
    method: 'POST',
    headers: gitlabHeaders(input.token),
    body: JSON.stringify({
      name: input.repoName,
      path: input.repoName,
      description: input.description ?? '',
      visibility: input.visibility,
      ...(namespaceId !== undefined ? { namespace_id: namespaceId } : {}),
    }),
  });

  if (createRes.status === 201 || createRes.status === 200) {
    const proj = (await createRes.json()) as {
      path_with_namespace: string;
      web_url: string;
      http_url_to_repo: string;
      default_branch?: string;
    };
    return {
      repoFullName: proj.path_with_namespace,
      webUrl: proj.web_url,
      cloneUrl: proj.http_url_to_repo,
      defaultBranch: proj.default_branch || 'main',
      created: true,
    };
  }

  if (createRes.status === 400) {
    const fullPath = `${targetOwner}/${input.repoName}`;
    const existingRes = await fetchImpl(`${base}/projects/${encodeURIComponent(fullPath)}`, {
      headers: gitlabHeaders(input.token),
    });
    if (existingRes.ok) {
      const proj = (await existingRes.json()) as {
        path_with_namespace: string;
        web_url: string;
        http_url_to_repo: string;
        default_branch?: string;
      };
      return {
        repoFullName: proj.path_with_namespace,
        webUrl: proj.web_url,
        cloneUrl: proj.http_url_to_repo,
        defaultBranch: proj.default_branch || 'main',
        created: false,
      };
    }
  }

  const errText = await createRes.text().catch(() => '');
  throw new RakkoError(
    'INTERNAL_ERROR',
    `Failed to create GitLab project "${targetOwner}/${input.repoName}" (HTTP ${createRes.status}): ${errText.slice(0, 200)}`,
  );
}
