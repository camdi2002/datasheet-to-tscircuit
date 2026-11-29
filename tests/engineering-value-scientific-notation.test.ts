import { expect, test } from "bun:test"
import { parseApplicationEngineeringValue } from "../src/server/modeling/application-fixture-contract/engineering-value"

test("parseApplicationEngineeringValue supports scientific notation, Greek mu/ohm symbols, and rejects misplaced units", () => {
  expect(parseApplicationEngineeringValue("1e-6")).toBe(1e-6)
  expect(parseApplicationEngineeringValue("4.7e-6F")).toBe(4.7e-6)
  expect(parseApplicationEngineeringValue("1E-6F")).toBe(1e-6)
  expect(parseApplicationEngineeringValue("1e-3uF")).toBe(1e-9)
  expect(parseApplicationEngineeringValue("0.47μH")).toBe(Number("0.47e-6"))
  expect(parseApplicationEngineeringValue("10kΩ")).toBe(10_000)
  expect(parseApplicationEngineeringValue("10mohm")).toBe(0.01)
  expect(parseApplicationEngineeringValue("10Mohm")).toBe(10_000_000)
  expect(parseApplicationEngineeringValue("ohm10")).toBeUndefined()
  expect(parseApplicationEngineeringValue("10kohmF")).toBeUndefined()
})
