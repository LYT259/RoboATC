/**
 * DispatchNtClient —— sim/fake-robot 闭环测试与仿真桥接专用的轻量 NT4 v4.1 客户端。
 *
 * 直接复用 sim/fake-robot 既有依赖 ws + @msgpack/msgpack，不改动 packages/nt-link，
 * 负责订阅单台 FakeRobot 的 `dispatchTopics.robotDispatchState`（`/roboatc/<N>/yieldState`）
 * 并下发 `dispatchTopics.robotDispatchCmd`（`/roboatc/<N>/dispatchDirective`）。
 */
import WebSocket from 'ws';
import { decodeMulti, encode } from '@msgpack/msgpack';
import {
  dispatchTopics,
  parseRobotDispatchReport,
  type RobotDispatchCommand,
  type RobotDispatchReport,
  type RobotId,
} from '@roboatc/show-protocol';

const SUBPROTO_41 = 'v4.1.networktables.first.wpi.edu';
const TYPE_JSON = 4;

export class DispatchNtClient {
  private readonly url: string;
  private readonly robot: RobotId;
  private ws: WebSocket | null = null;
  private readonly stateTopic: string;
  private readonly cmdTopic: string;
  private stateTopicId: number | null = null;
  private readonly cmdPubuid = 101;
  private cmdPublished = false;
  private latestReport: RobotDispatchReport | null = null;
  private readonly listeners = new Set<(r: RobotDispatchReport) => void>();

  constructor(url: string, robot: RobotId) {
    this.url = url;
    this.robot = robot;
    this.stateTopic = dispatchTopics.robotDispatchState(robot);
    this.cmdTopic = dispatchTopics.robotDispatchCmd(robot);
  }

  get report(): RobotDispatchReport | null {
    return this.latestReport;
  }

  onReport(cb: (report: RobotDispatchReport) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  async connect(timeoutMs = 5000): Promise<void> {
    const ws = new WebSocket(`${this.url}/nt/dispatch-sim-${this.robot}`, [SUBPROTO_41]);
    this.ws = ws;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`DispatchNtClient 连接 ${this.url} 超时`));
      }, timeoutMs);

      ws.once('open', () => {
        clearTimeout(timer);
        ws.send(
          JSON.stringify([
            {
              method: 'subscribe',
              params: { subuid: 1, topics: [this.stateTopic], options: { prefix: false } },
            },
            {
              method: 'publish',
              params: { name: this.cmdTopic, pubuid: this.cmdPubuid, type: 'json', properties: {} },
            },
          ]),
        );
        this.cmdPublished = true;
        resolve();
      });

      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        this.handleText(String(data));
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      for (const frame of Array.from(decodeMulti(buf))) {
        if (!Array.isArray(frame) || frame.length !== 4) continue;
        const [topicId, _ts, _dt, value] = frame as [number, number, number, unknown];
        if (this.stateTopicId !== null && topicId === this.stateTopicId && typeof value === 'string') {
          if (value.length === 0) continue;
          const parsed = parseRobotDispatchReport(value);
          if (parsed.ok) {
            this.latestReport = parsed.value;
            for (const cb of this.listeners) cb(parsed.value);
          }
        }
      }
    });
  }

  sendDispatchCommand(cmd: RobotDispatchCommand): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.cmdPublished) return;
    const tsUs = Math.round(performance.now() * 1000);
    this.ws.send(encode([this.cmdPubuid, tsUs, TYPE_JSON, JSON.stringify(cmd)]));
  }

  async close(): Promise<void> {
    if (!this.ws) return;
    const ws = this.ws;
    this.ws = null;
    if (ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
      setTimeout(() => {
        ws.terminate();
        resolve();
      }, 300);
    });
  }

  private handleText(text: string): void {
    let msgs: unknown;
    try {
      msgs = JSON.parse(text);
    } catch {
      return;
    }
    for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
      const { method, params } = (m ?? {}) as { method?: string; params?: Record<string, unknown> };
      if (method === 'announce' && params && params.name === this.stateTopic) {
        this.stateTopicId = Number(params.id);
      }
    }
  }
}
