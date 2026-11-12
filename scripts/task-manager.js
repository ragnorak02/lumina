/**
 * task-manager.js — Kanban task persistence for Claude Count tab.
 * Stores tasks as JSON file in the lumina data directory.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

class TaskManager {
  constructor(dataDir) {
    this._filePath = path.join(dataDir || path.join(__dirname, '..'), 'data', 'claude-tasks.json');
    this._tasks = [];
    this._load();
  }

  getAll(projectId) {
    if (projectId) return this._tasks.filter(t => t.projectId === projectId);
    return [...this._tasks];
  }

  getById(taskId) {
    return this._tasks.find(t => t.id === taskId) || null;
  }

  create(data) {
    const task = {
      id: crypto.randomUUID(),
      projectId: data.projectId || null,
      title: data.title || 'Untitled Task',
      description: data.description || '',
      status: data.status || 'queued',
      agentPid: data.agentPid || null,
      agentType: data.agentType || 'claude',
      order: typeof data.order === 'number' ? data.order : Date.now(),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this._tasks.push(task);
    this._persist();
    return { ok: true, task };
  }

  update(taskId, changes) {
    const task = this._tasks.find(t => t.id === taskId);
    if (!task) return { ok: false, error: 'Task not found' };

    const allowed = ['title', 'description', 'status', 'agentPid', 'agentType', 'projectId', 'order'];
    for (const key of allowed) {
      if (changes[key] !== undefined) task[key] = changes[key];
    }
    task.updatedAt = new Date().toISOString();
    this._persist();
    return { ok: true, task };
  }

  delete(taskId) {
    const idx = this._tasks.findIndex(t => t.id === taskId);
    if (idx === -1) return { ok: false, error: 'Task not found' };
    this._tasks.splice(idx, 1);
    this._persist();
    return { ok: true };
  }

  assignAgent(taskId, agentPid) {
    const task = this._tasks.find(t => t.id === taskId);
    if (!task) return { ok: false, error: 'Task not found' };
    task.agentPid = agentPid;
    task.status = 'in_progress';
    task.updatedAt = new Date().toISOString();
    this._persist();
    return { ok: true, task };
  }

  _load() {
    try {
      if (fs.existsSync(this._filePath)) {
        const raw = fs.readFileSync(this._filePath, 'utf-8');
        const data = JSON.parse(raw);
        if (Array.isArray(data.tasks)) {
          this._tasks = data.tasks;
          return;
        }
      }
    } catch { /* ignore */ }
    this._tasks = [];
  }

  _persist() {
    try {
      const dir = path.dirname(this._filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this._filePath, JSON.stringify({ version: 1, tasks: this._tasks }, null, 2), 'utf-8');
    } catch (err) {
      console.error('[TaskManager] Failed to persist:', err.message);
    }
  }
}

module.exports = TaskManager;
