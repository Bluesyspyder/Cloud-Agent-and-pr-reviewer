export { getPool, migrate, closePool } from "./client.ts";
export {
  createTask,
  updateTaskPrompt,
  getTask,
  listTasks,
  markRunning,
  finishTask,
  requestCancel,
  isCancelRequested,
  appendEvent,
  listEvents,
  type Task,
  type NewTask,
  type TaskSource,
  type TaskStatus,
  type StoredEvent,
} from "./queries.ts";
