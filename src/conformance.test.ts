import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { validateStrict } from "ctrf";
import { convertJUnitToCTRFReport } from "./convert.js";

const fixtures = [
	"test-junit.xml",
	"test-junit-nested.xml",
	"test-minitest-junit.xml",
	"test-surefire.xml",
	"test-surefire-flaky.xml",
	"test-surefire-retry.xml",
	"test-junit-problem-string.xml",
];

describe("CTRF 0.3.0 conversion", () => {
	it.each(fixtures)(
		"strictly validates real XML fixture %s",
		async (fixture) => {
			const report = await convertJUnitToCTRFReport(`reports/${fixture}`, {
				envProps: [
					"buildNumber=0",
					"nodeVersion=24",
					"buildUrl=https://example.com/build?x=y",
				],
			});
			expect(report?.specVersion).toBe("0.3.0");
			expect(report).not.toHaveProperty("runId");
			expect(report?.results.environment?.buildNumber).toBe(0);
			expect(report?.results.environment?.extra).toEqual({ nodeVersion: "24" });
			expect(report?.results.environment?.buildUrl).toBe(
				"https://example.com/build?x=y",
			);
			expect(() =>
				validateStrict(JSON.parse(JSON.stringify(report)), {
					specVersion: "0.3.0",
				}),
			).not.toThrow();
		},
	);
	it("uses the initial attempt in history and the final rerun as the failed result", async () => {
		const report = await convertJUnitToCTRFReport(
			"reports/test-surefire-retry.xml",
		);
		const test = report?.results.tests[0];
		expect(test?.retryAttempts?.map((attempt) => attempt.attempt)).toEqual([
			1, 2,
		]);
		expect(test?.retryAttempts?.[0].stdout?.join("\n")).toContain(
			"Run 1 output",
		);
		expect(test?.retryAttempts?.[1].stdout?.join("\n")).toContain(
			"Run 2 output",
		);
		expect(test?.stdout?.join("\n")).toContain("Run 3 output");
		expect(test?.message).toBe("NullPointerException occurred");
	});
	it("preserves XML order when failure and error retries alternate", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "junit-order-"));
		const file = path.join(directory, "report.xml");
		try {
			await fs.writeFile(
				file,
				'<testsuite name="suite"><testcase name="test" classname="suite" time="1"><failure message="initial"/><rerunError message="second"/><rerunFailure message="third"/><rerunError message="final"/></testcase></testsuite>',
			);
			const report = await convertJUnitToCTRFReport(file);
			const test = report?.results.tests[0];
			expect(test?.retryAttempts?.map((attempt) => attempt.message)).toEqual([
				"initial",
				"second",
				"third",
			]);
			expect(test?.message).toBe("final");
			expect(test?.retries).toBe(3);
			expect(() => validateStrict(report)).not.toThrow();
		} finally {
			await fs.rm(directory, { recursive: true });
		}
	});
	it("keeps assertion failures on the attempt that produced them", async () => {
		const directory = await fs.mkdtemp(
			path.join(os.tmpdir(), "junit-assertions-"),
		);
		try {
			const file = path.join(directory, "report.xml");
			await fs.writeFile(
				file,
				`<testsuite name="suite">
				<testcase name="mixed"><failure message="first"/><failure>second</failure><failure/></testcase>
				<testcase name="rerun"><failure message="initial"/><rerunError message="error"/><rerunFailure message="final"><stackTrace>trace</stackTrace></rerunFailure></testcase>
				<testcase name="recovered"><flakyFailure message="old"/></testcase>
				<testcase name="empty"><failure/></testcase>
			</testsuite>`,
			);
			const report = await convertJUnitToCTRFReport(file);
			const [mixed, rerun, recovered, empty] = report?.results.tests ?? [];
			expect(mixed.message).toBe("first");
			expect(mixed.assertionFailures).toEqual([
				{ message: "first" },
				{ trace: "second" },
			]);
			expect(rerun.retryAttempts?.[0].assertionFailures).toEqual([
				{ message: "initial" },
			]);
			expect(rerun.retryAttempts?.[1]).not.toHaveProperty("assertionFailures");
			expect(rerun.assertionFailures).toEqual([
				{ message: "final", trace: "trace" },
			]);
			expect(recovered.retryAttempts?.[0].assertionFailures).toEqual([
				{ message: "old" },
			]);
			expect(recovered).not.toHaveProperty("assertionFailures");
			expect(empty).not.toHaveProperty("assertionFailures");
			expect(() => validateStrict(report)).not.toThrow();
		} finally {
			await fs.rm(directory, { recursive: true });
		}
	});
	it.each(["", "3abc", "1.5"])(
		"rejects invalid buildNumber %s",
		async (value) => {
			await expect(
				convertJUnitToCTRFReport("reports/test-junit.xml", {
					envProps: [`buildNumber=${value}`],
				}),
			).rejects.toThrow("buildNumber must be an integer");
		},
	);
});

describe("converter identity", () => {
	it("keeps logical IDs independent of display prefixing and uses distinct execution/attempt IDs", async () => {
		const one = await convertJUnitToCTRFReport(
			"reports/test-surefire-retry.xml",
			{ runId: "run", shardId: "one", useSuiteName: true },
		);
		const two = await convertJUnitToCTRFReport(
			"reports/test-surefire-retry.xml",
			{ runId: "run", shardId: "two", useSuiteName: false },
		);
		if (!one || !two) throw new Error("Expected converted reports");
		expect(one?.results.tests[0].testId).toBe(two?.results.tests[0].testId);
		expect(one?.results.tests[0].executionId).not.toBe(
			two?.results.tests[0].executionId,
		);
		expect(one?.runId).toBe(two?.runId);
		expect(one?.results.tests[0].attemptId).toBeTruthy();
		expect(
			one?.results.tests[0].retryAttempts?.map((attempt) => attempt.attemptId),
		).not.toContain(one?.results.tests[0].attemptId);
		expect(
			new Set(
				one?.results.tests[0].retryAttempts?.map(
					(attempt) => attempt.attemptId,
				),
			).size,
		).toBe(2);
		expect(one?.results.environment?.shardId).toBe("one");
		expect(() => validateStrict(one, { specVersion: "0.3.0" })).not.toThrow();
	});
});

describe("JUnit diagnostic and extension regressions", () => {
	it.each([
		["testsuites", ""],
		["testsuite", ""],
		["testsuites", "testsuite"],
	])("reads cases in attribute-free %s/%s containers", async (root, nested) => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "junit-root-"));
		try {
			const file = path.join(directory, "input.xml");
			const cases =
				'<testcase name="passes" time="0.01"/><testcase name="fails" time="0.02"><failure message="expected"/></testcase>';
			await fs.writeFile(
				file,
				`<${root}>${nested ? `<${nested}>${cases}</${nested}>` : cases}</${root}>`,
			);
			const report = await convertJUnitToCTRFReport(file);
			expect(report?.results.summary).toMatchObject({
				tests: 2,
				passed: 1,
				failed: 1,
			});
			expect(
				report?.results.tests.map(({ name, status }) => ({ name, status })),
			).toEqual([
				{ name: "passes", status: "passed" },
				{ name: "fails", status: "failed" },
			]);
			expect(() => validateStrict(report)).not.toThrow();
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
	it("reports tests that GoogleTest and CTest disabled as skipped", async () => {
		const directory = await fs.mkdtemp(
			path.join(os.tmpdir(), "junit-disabled-"),
		);
		try {
			const file = path.join(directory, "input.xml");
			await fs.writeFile(
				file,
				`<testsuites>
					<testsuite name="Cart" tests="3" failures="0" disabled="1" skipped="1" errors="0">
						<testcase name="AddsItem" status="run" result="completed" time="0." classname="Cart"/>
						<testcase name="DISABLED_AppliesCoupon" status="notrun" result="suppressed" time="0." classname="Cart"/>
						<testcase name="SkipsOnMac" status="run" result="skipped" time="0." classname="Cart"><skipped message="needs linux"/></testcase>
					</testsuite>
					<testsuite name="ctest" tests="3" failures="1" disabled="1" skipped="0">
						<testcase name="ok" classname="ok" time="0.02" status="run"/>
						<testcase name="bad" classname="bad" time="0.02" status="fail"><failure message="Failed"/></testcase>
						<testcase name="off" classname="off" time="0" status="disabled"><system-out>Disabled</system-out></testcase>
					</testsuite>
				</testsuites>`,
			);
			const report = await convertJUnitToCTRFReport(file);
			expect(
				report?.results.tests.map(({ name, status }) => [name, status]),
			).toEqual([
				["AddsItem", "passed"],
				["DISABLED_AppliesCoupon", "skipped"],
				["SkipsOnMac", "skipped"],
				["ok", "passed"],
				["bad", "failed"],
				["off", "skipped"],
			]);
			expect(report?.results.summary).toMatchObject({
				passed: 2,
				failed: 1,
				skipped: 3,
			});
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});
	it.each(["failure", "error"])(
		"preserves plain text and attributed %s bodies",
		async (tag) => {
			const directory = await fs.mkdtemp(
				path.join(os.tmpdir(), "junit-diagnostics-"),
			);
			try {
				for (const attributes of [
					"",
					' message="fixture failure" type="FixtureError"',
				]) {
					const file = path.join(directory, "input.xml");
					await fs.writeFile(
						file,
						`<testsuite name="suite"><testcase name="case" time="0.01"><${tag}${attributes}><![CDATA[fixture trace
    at source.js:1:1]]></${tag}></testcase></testsuite>`,
					);
					const report = await convertJUnitToCTRFReport(file);
					expect(report?.results.tests[0].trace).toBe(
						"fixture trace\n    at source.js:1:1",
					);
					expect(report?.results.tests[0].status).toBe("failed");
					if (attributes)
						expect(report?.results.tests[0].message).toBe("fixture failure");
					expect(() => validateStrict(report)).not.toThrow();
				}
			} finally {
				await fs.rm(directory, { recursive: true, force: true });
			}
		},
	);
	it.each(["ctrf.fixture", "ctrf/fixture"])(
		"rejects reserved environment key %s without writing a report",
		async (key) => {
			const directory = await fs.mkdtemp(
				path.join(os.tmpdir(), "junit-reserved-"),
			);
			const outputPath = path.join(directory, "output.json");
			try {
				await expect(
					convertJUnitToCTRFReport("reports/test-junit.xml", {
						envProps: [`${key}=third-party`],
						outputPath,
					}),
				).rejects.toThrow("reserved CTRF extension namespace");
				await expect(fs.access(outputPath)).rejects.toThrow();
			} finally {
				await fs.rm(directory, { recursive: true, force: true });
			}
		},
	);
	it("preserves permitted vendor extension names", async () => {
		const report = await convertJUnitToCTRFReport("reports/test-junit.xml", {
			envProps: [
				"vendor.fixture=value",
				"vendor/fixture=value",
				"ctrfixture=value",
			],
		});
		expect(report?.results.environment?.extra).toEqual({
			"vendor.fixture": "value",
			"vendor/fixture": "value",
			ctrfixture: "value",
		});
	});
});
