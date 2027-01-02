import { describe, expect, it } from "vitest";
import { createSupabaseDatabase } from "../src/db/client.js";
import { createSupabaseTaskStore } from "../src/db/task-store.js";
import { createTaskService } from "../src/tasks/service.js";
import {
  createFakeSupabase,
  type FakeSupabase,
} from "./helpers/fake-supabase.js";

const OWNER_A = "9000000001";
const OWNER_B = "999999999";
const CHAT_ID = 777;

const fastRetry = {
  sleep: async () => {},
  random: () => 0,
  baseDelayMs: 1,
  maxDelayMs: 2,
};

function setup(fake: FakeSupabase = createFakeSupabase()) {
  const db = createSupabaseDatabase({
    url: "https://fake-project.supabase.co",
    serviceRoleKey: "sb_secret_synthetic_tasks_0123456789",
    fetchImpl: fake.fetch,
  });
  const store = createSupabaseTaskStore({ db, retry: fastRetry });
  const service = createTaskService(store);
  return { fake, db, store, service };
}

describe("task service", () => {
  it("validates and creates tasks idempotently per owner", async () => {
    const { service, fake } = setup();
    const first = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Research prospects",
      objective: "Find roofing companies and record verified details.",
      priority: 80,
      max_attempts: 4,
      idempotency_key: "task:prospects-1",
      next_run_at: "2027-01-02T10:00:00+00:00",
    });
    expect(first.created).toBe(true);
    expect(first.task).toMatchObject({
      ownerId: OWNER_A,
      chatId: CHAT_ID,
      title: "Research prospects",
      status: "queued",
      priority: 80,
      maxAttempts: 4,
      attempts: 0,
      progress: 0,
      nextRunAt: "2027-01-02T10:00:00.000Z",
      idempotencyKey: "task:prospects-1",
    });

    const duplicate = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Different title is ignored for same key",
      objective: "Should return existing task",
      idempotency_key: "task:prospects-1",
    });
    expect(duplicate.created).toBe(false);
    expect(duplicate.task.id).toBe(first.task.id);

    const otherOwner = await service.createTask(OWNER_B, CHAT_ID, {
      title: "Other owner",
      objective: "Independent task",
      idempotency_key: "task:prospects-1",
    });
    expect(otherOwner.created).toBe(true);
    expect(otherOwner.task.id).not.toBe(first.task.id);

    await expect(
      service.createTask(OWNER_A, CHAT_ID, { title: "", objective: "x" }),
    ).rejects.toThrow(/Invalid task input/);
    await expect(
      service.createTask(OWNER_A, CHAT_ID, {
        title: "Bad",
        objective: "Bad key",
        idempotency_key: "has spaces",
      }),
    ).rejects.toThrow(/idempotency_key/);
    await expect(
      service.createTask(OWNER_A, -1, { title: "Bad", objective: "x" }),
    ).rejects.toThrow(/chat id/);
    expect(fake.state.tasks).toHaveLength(2);
  });

  it("lists, fetches and cancels tasks with owner isolation and step skipping", async () => {
    const { service, store, fake } = setup();
    const low = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Low",
      objective: "Low priority",
      priority: 10,
      next_run_at: "2027-01-02T00:00:00Z",
    });
    const high = await service.createTask(OWNER_A, CHAT_ID, {
      title: "High",
      objective: "High priority",
      priority: 90,
      next_run_at: "2027-01-02T00:00:00Z",
    });
    await service.createTask(OWNER_B, CHAT_ID, {
      title: "Other",
      objective: "Other owner",
    });

    const listed = await service.listTasks(OWNER_A);
    expect(listed).toHaveLength(2);
    const filtered = await service.listTasks(OWNER_A, { status: "queued" });
    expect(filtered).toHaveLength(2);
    expect(await service.listTasks(OWNER_A, { status: "completed" })).toEqual(
      [],
    );

    await store.createSteps(OWNER_A, high.task.id, [
      { title: "One", instruction: "Do one" },
      { title: "Two", instruction: "Do two" },
    ]);
    const detail = await service.getTask(OWNER_A, high.task.id);
    expect(detail.steps.map((step) => step.title)).toEqual(["One", "Two"]);
    await expect(service.getTask(OWNER_B, high.task.id)).rejects.toThrow(
      /Task not found/,
    );

    const claimed = await store.claimNextTask(
      OWNER_A,
      "worker-a",
      new Date("2027-01-02T01:00:00Z"),
      60_000,
    );
    expect(claimed?.id).toBe(high.task.id);
    const runningStep = detail.steps[0]!;
    await store.updateStep(OWNER_A, runningStep.id, {
      status: "running",
      startedAt: "2027-01-02T01:00:01.000Z",
    });

    const cancelled = await service.cancelTask(OWNER_A, high.task.id);
    expect(cancelled.task.status).toBe("cancelled");
    expect(cancelled.task.error).toBe("Cancelled by owner");
    expect(cancelled.task.leaseOwner).toBeNull();
    expect(cancelled.steps.map((step) => step.status)).toEqual([
      "skipped",
      "skipped",
    ]);

    await expect(service.cancelTask(OWNER_A, high.task.id)).rejects.toThrow(
      /already cancelled/,
    );
    await expect(service.cancelTask(OWNER_B, low.task.id)).rejects.toThrow(
      /Task not found/,
    );
    expect(fake.state.tasks).toHaveLength(3);
  });

  it("validates and manages scheduled jobs", async () => {
    const { service, store, fake } = setup();
    const interval = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "Weekly pipeline review",
      objective: "Review leads needing follow-up",
      recurrence: "interval",
      interval_minutes: 60,
      next_run_at: "2027-01-02T09:00:00Z",
    });
    expect(interval).toMatchObject({
      ownerId: OWNER_A,
      chatId: CHAT_ID,
      recurrence: "interval",
      intervalMinutes: 60,
      status: "active",
      nextRunAt: "2027-01-02T09:00:00.000Z",
    });

    const daily = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "Daily check",
      objective: "Check task list",
      recurrence: "daily",
      next_run_at: "2027-01-02T09:00:00Z",
    });
    expect(daily.intervalMinutes).toBeNull();

    await expect(
      service.createScheduledJob(OWNER_A, CHAT_ID, {
        name: "Bad interval",
        objective: "Missing interval",
        recurrence: "interval",
        next_run_at: "2027-01-02T09:00:00Z",
      }),
    ).rejects.toThrow(/interval_minutes is required/);
    await expect(
      service.createScheduledJob(OWNER_A, CHAT_ID, {
        name: "Bad daily",
        objective: "Interval should be omitted",
        recurrence: "daily",
        interval_minutes: 5,
        next_run_at: "2027-01-02T09:00:00Z",
      }),
    ).rejects.toThrow(/must be omitted/);
    await expect(
      service.createScheduledJob(OWNER_A, CHAT_ID, {
        name: "Bad date",
        objective: "Invalid date",
        recurrence: "once",
        next_run_at: "tomorrow",
      }),
    ).rejects.toThrow(/Invalid schedule input/);

    const listed = await service.listScheduledJobs(OWNER_A);
    expect(listed.map((job) => job.name).sort()).toEqual(
      ["Weekly pipeline review", "Daily check"].sort(),
    );
    expect(await service.listScheduledJobs(OWNER_B)).toEqual([]);

    const paused = await service.updateScheduledJobStatus(
      OWNER_A,
      interval.id,
      "paused",
    );
    expect(paused.status).toBe("paused");
    const resumed = await service.updateScheduledJobStatus(
      OWNER_A,
      interval.id,
      "active",
    );
    expect(resumed.status).toBe("active");
    const cancelled = await service.updateScheduledJobStatus(
      OWNER_A,
      daily.id,
      "cancelled",
    );
    expect(cancelled.status).toBe("cancelled");

    await expect(
      service.updateScheduledJobStatus(OWNER_A, daily.id, "active"),
    ).rejects.toThrow(/Cancelled scheduled jobs cannot be changed/);
    await expect(
      service.updateScheduledJobStatus(OWNER_A, interval.id, "unknown"),
    ).rejects.toThrow(/Invalid schedule status/);
    await expect(
      service.updateScheduledJobStatus(OWNER_B, interval.id, "paused"),
    ).rejects.toThrow(/Scheduled job not found/);

    // A completed once-job is immutable.
    const once = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "One shot",
      objective: "Run once",
      recurrence: "once",
      next_run_at: "2027-01-02T09:00:00Z",
    });
    await store.updateScheduledJob(OWNER_A, once.id, { status: "completed" });
    await expect(
      service.updateScheduledJobStatus(OWNER_A, once.id, "active"),
    ).rejects.toThrow(/Completed scheduled jobs cannot be changed/);
    expect(fake.state.scheduledJobs).toHaveLength(3);
  });
});

describe("task store leases, recovery and schedule materialization", () => {
  it("claims due tasks by priority and extends leases only for the owner worker", async () => {
    const { store, service } = setup();
    const low = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Low",
      objective: "Low",
      priority: 10,
      next_run_at: "2027-01-02T00:00:00Z",
    });
    const high = await service.createTask(OWNER_A, CHAT_ID, {
      title: "High",
      objective: "High",
      priority: 90,
      next_run_at: "2027-01-02T00:00:00Z",
    });
    const future = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Future",
      objective: "Later",
      next_run_at: "2027-01-03T00:00:00Z",
    });
    await service.createTask(OWNER_B, CHAT_ID, {
      title: "Other owner",
      objective: "Not claimable by A",
      next_run_at: "2027-01-02T00:00:00Z",
    });

    const now = new Date("2027-01-02T01:00:00.000Z");
    const claimed = await store.claimNextTask(OWNER_A, "worker-1", now, 60_000);
    expect(claimed).toMatchObject({
      id: high.task.id,
      status: "running",
      attempts: 1,
      leaseOwner: "worker-1",
      leaseUntil: "2027-01-02T01:01:00.000Z",
    });

    expect(
      await store.extendLease(
        OWNER_A,
        high.task.id,
        "worker-1",
        new Date("2027-01-02T01:00:30.000Z"),
        120_000,
      ),
    ).toBe(true);
    expect(
      await store.extendLease(
        OWNER_A,
        high.task.id,
        "worker-2",
        new Date("2027-01-02T01:00:30.000Z"),
        120_000,
      ),
    ).toBe(false);
    expect(
      await store.extendLease(
        OWNER_B,
        high.task.id,
        "worker-1",
        new Date("2027-01-02T01:00:30.000Z"),
        120_000,
      ),
    ).toBe(false);

    const next = await store.claimNextTask(
      OWNER_A,
      "worker-2",
      new Date("2027-01-02T01:00:40.000Z"),
      60_000,
    );
    expect(next?.id).toBe(low.task.id);
    expect(
      await store.claimNextTask(
        OWNER_A,
        "worker-2",
        new Date("2027-01-02T01:00:40.000Z"),
        60_000,
      ),
    ).toBeNull();
    // Future task is not claimable before next_run_at.
    await store.updateClaimedTask(OWNER_A, low.task.id, "worker-2", {
      status: "completed",
      completedAt: "2027-01-02T01:00:41.000Z",
    });
    expect(
      await store.claimNextTask(
        OWNER_A,
        "worker-2",
        new Date("2027-01-02T01:00:41.000Z"),
        60_000,
      ),
    ).toBeNull();
    expect(future.task.status).toBe("queued");
  });

  it("recovers expired leases, requeues interrupted steps and fails exhausted tasks", async () => {
    const { store, service } = setup();
    const recoverable = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Recoverable",
      objective: "Recover after crash",
      max_attempts: 3,
      next_run_at: "2027-01-02T00:00:00Z",
    });
    const [step] = await store.createSteps(OWNER_A, recoverable.task.id, [
      { title: "Step", instruction: "Do work" },
    ]);
    const exhausted = await service.createTask(OWNER_A, CHAT_ID, {
      title: "Exhausted",
      objective: "No retries left",
      max_attempts: 1,
      next_run_at: "2027-01-02T00:00:00Z",
    });
    await store.createSteps(OWNER_A, exhausted.task.id, [
      { title: "Step", instruction: "Do work" },
    ]);

    const t0 = new Date("2027-01-02T01:00:00.000Z");
    const first = await store.claimNextTask(OWNER_A, "worker-1", t0, 30_000);
    expect(first?.id).toBe(recoverable.task.id);
    await store.updateStep(OWNER_A, step!.id, {
      status: "running",
      attempts: 1,
      startedAt: t0.toISOString(),
      output: "partial",
    });
    await store.updateClaimedTask(OWNER_A, recoverable.task.id, "worker-1", {
      progress: 40,
    });

    // Lease expired: the interrupted task is requeued, its running step is
    // reset to pending, and the claim immediately picks it up again.
    const t1 = new Date("2027-01-02T01:01:00.000Z");
    const recovered = await store.claimNextTask(
      OWNER_A,
      "worker-2",
      t1,
      30_000,
    );
    expect(recovered?.id).toBe(recoverable.task.id);
    expect(recovered).toMatchObject({
      status: "running",
      attempts: 2,
      leaseOwner: "worker-2",
      progress: 40,
    });
    const recoveredStep = (
      await store.listSteps(OWNER_A, recoverable.task.id)
    )[0]!;
    expect(recoveredStep.status).toBe("pending");
    expect(recoveredStep.output).toBeNull();
    expect(recoveredStep.error).toContain("lease expired");

    // The pending task can now be claimed; its only attempt is consumed.
    const claimedExhausted = await store.claimNextTask(
      OWNER_A,
      "worker-2",
      t1,
      30_000,
    );
    expect(claimedExhausted?.id).toBe(exhausted.task.id);
    expect(claimedExhausted?.attempts).toBe(1);

    // When that lease expires too, the task is failed rather than retried.
    const t2 = new Date("2027-01-02T01:02:00.000Z");
    await store.claimNextTask(OWNER_A, "worker-3", t2, 30_000);
    const exhaustedAfter = await store.getTask(OWNER_A, exhausted.task.id);
    expect(exhaustedAfter).toMatchObject({
      status: "failed",
      leaseOwner: null,
      error: expect.stringContaining("lease expired"),
    });
  });

  it("materializes due schedules idempotently and advances recurrence", async () => {
    const { store, service, fake } = setup();
    const due = new Date("2027-01-02T09:00:00.000Z");
    const once = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "Once",
      objective: "One-off task",
      recurrence: "once",
      next_run_at: due.toISOString(),
    });
    const interval = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "Hourly",
      objective: "Recurring task",
      recurrence: "interval",
      interval_minutes: 60,
      next_run_at: due.toISOString(),
    });
    const future = await service.createScheduledJob(OWNER_A, CHAT_ID, {
      name: "Future",
      objective: "Not due yet",
      recurrence: "daily",
      next_run_at: "2027-01-03T09:00:00.000Z",
    });
    await service.createScheduledJob(OWNER_B, CHAT_ID, {
      name: "Other owner due",
      objective: "Different owner",
      recurrence: "once",
      next_run_at: due.toISOString(),
    });

    const now = new Date("2027-01-02T09:05:00.000Z");
    expect(await store.claimDueScheduledJobs(OWNER_A, now, 10)).toBe(2);
    const tasks = await service.listTasks(OWNER_A);
    expect(tasks).toHaveLength(2);
    const onceTask = tasks.find((task) => task.title === "Once")!;
    const intervalTask = tasks.find((task) => task.title === "Hourly")!;
    expect(onceTask.idempotencyKey).toMatch(
      new RegExp(`^schedule:${once.id}:\\d+$`),
    );

    const onceAfter = (await store.getScheduledJob(OWNER_A, once.id))!;
    expect(onceAfter.status).toBe("completed");
    expect(onceAfter.lastTaskId).toBe(onceTask.id);
    const intervalAfter = (await store.getScheduledJob(OWNER_A, interval.id))!;
    expect(intervalAfter.status).toBe("active");
    expect(intervalAfter.lastRunAt).toBe(now.toISOString());
    // Old due time was 09:00 + 1h = 10:00 > 09:05, so next run is 10:00.
    expect(intervalAfter.nextRunAt).toBe("2027-01-02T10:00:00.000Z");

    // Other owner's job was untouched and future job is not due.
    const otherJobs = fake.state.scheduledJobs.filter(
      (job) => job.owner_id === OWNER_B,
    );
    expect(otherJobs[0]!.status).toBe("active");
    expect(otherJobs[0]!.last_task_id ?? null).toBeNull();
    expect((await store.getScheduledJob(OWNER_A, future.id))?.status).toBe(
      "active",
    );

    // Replaying the same schedule epoch cannot enqueue a duplicate task.
    const jobRow = fake.state.scheduledJobs.find(
      (row) => row.id === interval.id,
    )!;
    jobRow.next_run_at = due.toISOString();
    expect(await store.claimDueScheduledJobs(OWNER_A, now, 10)).toBe(1);
    expect(await service.listTasks(OWNER_A)).toHaveLength(2);

    // A missed interval produces a single catch-up task and jumps forward
    // rather than replaying every missed run.
    jobRow.next_run_at = "2027-01-01T00:00:00.000Z";
    const later = new Date("2027-01-02T12:30:00.000Z");
    expect(await store.claimDueScheduledJobs(OWNER_A, later, 10)).toBe(1);
    const intervalLater = (await store.getScheduledJob(OWNER_A, interval.id))!;
    expect(intervalLater.nextRunAt).toBe("2027-01-02T13:30:00.000Z");
    expect(await service.listTasks(OWNER_A)).toHaveLength(3);
    // A subsequent tick does not enqueue the same missed run again.
    expect(await store.claimDueScheduledJobs(OWNER_A, later, 10)).toBe(0);
    expect(await service.listTasks(OWNER_A)).toHaveLength(3);
    expect(intervalTask.id).not.toBe(onceTask.id);
  });
});
