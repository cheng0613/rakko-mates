import { describe, expect, it } from 'vitest';
import {
  getProjectInitial,
  inferProjectNameFromDir,
  inferProjectNameFromRepoUrl,
  joinDisplayPath,
  previewProjectFolderSlug,
  validateGitRepoUrlInput,
} from './NewProjectModal.js';

describe('NewProjectModal helpers', () => {
  it('derives project initials with "P" fallback', () => {
    expect(getProjectInitial('')).toBe('P');
    expect(getProjectInitial('   ')).toBe('P');
    expect(getProjectInitial('rakko-mates')).toBe('R');
    expect(getProjectInitial('电商系统')).toBe('电');
  });

  it('infers project names from HTTPS, SSH, SCP URLs and local folder paths', () => {
    expect(inferProjectNameFromRepoUrl('https://github.com/owner/my-app.git')).toBe('my-app');
    expect(inferProjectNameFromRepoUrl('https://gitlab.com/group/sub/service/')).toBe('service');
    expect(inferProjectNameFromRepoUrl('git@github.com:owner/cool-repo.git')).toBe('cool-repo');
    expect(inferProjectNameFromRepoUrl('ssh://git@gitlab.example.com:2222/team/api.git')).toBe('api');

    expect(inferProjectNameFromDir('C:\\Users\\chiaki\\Desktop\\Project\\')).toBe('Project');
    expect(inferProjectNameFromDir('/Users/chiaki/code/demo-app')).toBe('demo-app');
  });

  it('computes folder slugs and display paths consistently', () => {
    expect(previewProjectFolderSlug('My Demo App!')).toBe('my-demo-app');
    expect(previewProjectFolderSlug('  电商中心 01  ')).toBe('电商中心-01');
    expect(joinDisplayPath('C:/Users/chiaki/Desktop/', 'my-app')).toBe('C:/Users/chiaki/Desktop/my-app');
    expect(joinDisplayPath('C:\\Users\\chiaki\\Desktop\\', 'my-app')).toBe('C:\\Users\\chiaki\\Desktop\\my-app');
  });

  it('validates HTTPS/SSH/SCP Git URLs while rejecting credentials and flag injection', () => {
    expect(validateGitRepoUrlInput('https://github.com/owner/repo.git')).toBe(true);
    expect(validateGitRepoUrlInput('https://gitlab.com/owner/repo')).toBe(true);
    expect(validateGitRepoUrlInput('git@github.com:owner/repo.git')).toBe(true);
    expect(validateGitRepoUrlInput('ssh://git@github.com/owner/repo.git')).toBe(true);

    expect(validateGitRepoUrlInput('')).toBe(false);
    expect(validateGitRepoUrlInput('--upload-pack=evil')).toBe(false);
    expect(validateGitRepoUrlInput('https://user:secret@github.com/owner/repo.git')).toBe(false);
    expect(validateGitRepoUrlInput('ssh://git:secret@github.com/owner/repo.git')).toBe(false);
    expect(validateGitRepoUrlInput('ftp://github.com/owner/repo.git')).toBe(false);
  });
});
