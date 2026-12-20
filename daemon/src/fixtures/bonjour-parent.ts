// Test fixture: starts the Bonjour guard around a long sleep, prints the child's pid, then hangs until killed.
import { spawnGuarded } from "../bonjour"

const guard = spawnGuarded(["sleep", "37"])
console.log(await guard.childPid)
setInterval(() => {}, 1000)
