import { getConfig } from '../config.js';
import { CloudBackend } from './cloud.js';
import { AgyBackend } from './agy.js';

const cloud = new CloudBackend();
const agy = new AgyBackend();

export function activeBackendName() {
  return String(getConfig().backends?.active || 'cloud');
}

export function getBackend(name = activeBackendName()) {
  if (name === 'agy') return agy;
  if (name === 'cloud') return cloud;
  throw new Error(`未知后端 ${name}（仅支持 cloud / agy）`);
}

export function listBackends() {
  return [
    { name: 'cloud', label: '官方托管 Web API（Gemini Interactions / Antigravity agent）' },
    { name: 'agy', label: 'Ubuntu + agy 1.4.12 自建包装层' },
  ];
}
