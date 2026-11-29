import { describe, expect, it } from 'vitest';
import { applyAlias, branchToDir, parseGitUrl, repoDir } from '../paths.js';

describe('parseGitUrl', () => {
  it('解析 scp 风格 ssh 地址', () => {
    expect(parseGitUrl('git@git.example.com:acme/xxx.git')).toEqual({
      host: 'git.example.com',
      owner: 'acme',
      repo: 'xxx',
    });
  });

  it('解析 https 地址', () => {
    expect(parseGitUrl('https://github.com/aaa/bbb.git')).toEqual({
      host: 'github.com',
      owner: 'aaa',
      repo: 'bbb',
    });
  });

  it('支持多级 owner', () => {
    expect(parseGitUrl('https://gitlab.com/group/sub/repo.git')).toEqual({
      host: 'gitlab.com',
      owner: 'group/sub',
      repo: 'repo',
    });
  });

  it('无扩展名也可解析', () => {
    expect(parseGitUrl('git@host:o/r')).toEqual({
      host: 'host',
      owner: 'o',
      repo: 'r',
    });
  });

  it('缺少 owner/repo 抛错', () => {
    expect(() => parseGitUrl('https://github.com/only')).toThrow();
  });
});

describe('applyAlias', () => {
  it('命中别名则替换', () => {
    expect(applyAlias('github.com', { 'github.com': 'github' })).toBe('github');
  });
  it('未命中保持原样', () => {
    expect(applyAlias('git.example.com', { 'github.com': 'github' })).toBe('git.example.com');
  });
});

describe('branchToDir', () => {
  it('斜杠转义为双下划线', () => {
    expect(branchToDir('feat/xxx')).toBe('feat__xxx');
  });
  it('多级斜杠全部转义', () => {
    expect(branchToDir('feat/a/b')).toBe('feat__a__b');
  });
  it('无斜杠保持原样', () => {
    expect(branchToDir('master')).toBe('master');
  });
});

describe('repoDir', () => {
  it('无别名按原始 host 派生', () => {
    expect(repoDir('/root', 'git@git.example.com:acme/xxx.git', {})).toBe(
      '/root/git.example.com/acme/xxx',
    );
  });
  it('有别名用别名替换 host', () => {
    expect(
      repoDir('/root', 'https://github.com/aaa/bbb.git', {
        'github.com': 'github',
      }),
    ).toBe('/root/github/aaa/bbb');
  });
  it('空串 host alias 省略 host 层', () => {
    expect(repoDir('/root', 'git@git.example.com:acme/xxx.git', { 'git.example.com': '' })).toBe(
      '/root/acme/xxx',
    );
  });
  it('空串 host/owner 组 alias 让仓库直接落到 cloneDir 下', () => {
    expect(
      repoDir('/workdir', 'git@git.example.com:acme/workspace.git', {
        'git.example.com/acme': '',
      }),
    ).toBe('/workdir/workspace');
  });
  it('组 alias 可替换为自定义路径段', () => {
    expect(
      repoDir('/workdir', 'git@git.example.com:acme/workspace.git', {
        'git.example.com/acme': 'acme-flat',
      }),
    ).toBe('/workdir/acme-flat/workspace');
  });
  it('组 alias 按最长前缀匹配，剩余 owner 段原样保留', () => {
    expect(
      repoDir('/workdir', 'git@git.example.com:acme/sub/xxx.git', {
        'git.example.com': '',
        'git.example.com/acme': 'group',
      }),
    ).toBe('/workdir/group/sub/xxx');
  });
});
