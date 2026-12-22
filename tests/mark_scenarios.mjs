// Run by test_api.py: marks the scenarios it is given and prints the index of each right answer.
import { readFileSync } from "node:fs";
import { markChoices } from "../frontend/scenarios.js";

const { scenarios, aircraft } = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(scenarios.map((scenario) => {
  const marked = markChoices(scenario, aircraft.find(({ id }) => id === scenario.aircraft));
  return marked.flatMap(({ right }, index) => (right ? [index] : []));
})));
