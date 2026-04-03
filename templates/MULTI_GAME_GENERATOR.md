# LUMINA MULTI GAME GENERATOR
# Studio Game Factory

This prompt generates multiple new LUMINA game projects.

Claude Code must use:

GAME_TEMPLATE.md  
GAME_DIRECTION_TEMPLATE.md  
GAME_GENERATOR.md  

---

# Important Rules

Before generating games:

1. Scan the directory

```
Z:\Development\lumina
```

2. Detect existing game folders.

3. Do NOT recreate games that already exist.

4. Only generate **new game concepts**.

---

# Game Selection Strategy

Claude should generate games that:

• use different genres  
• expand the LUMINA portfolio  
• avoid duplicates of existing projects  

Possible genres:

Platformer  
Roguelike  
RPG  
Puzzle  
Racing  
Tower Defense  
Sandbox  
Fishing  
Creature Collector  
Fighting  
Simulation  

---

# Generation Workflow

For each new game:

### 1 Create Project Folder

Create inside:

```
Z:\Development\lumina
```

Example:

```
lumina/skyTemple
lumina/crystalQuest
lumina/mechArena
```

---

### 2 Generate Game Direction

Create a `game_direction.md` file using the template.

Define:

- genre
- core mechanics
- player abilities
- enemy types
- level structure
- progression

---

### 3 Generate Project Structure

Using `GAME_TEMPLATE.md` create:

```
assets/
scenes/
scripts/
tests/
refImages/
```

---

### 4 Generate Required Files

```
CLAUDE.md
game.config.json
project_status.json
achievements.json
test_plan.md
git_workflow.md
```

---

### 5 Create Prototype

Implement the minimum playable prototype.

Examples:

Platformer → player jump + enemy  
Racing → player vehicle + track  
Puzzle → interaction system  
RPG → character movement + combat  

---

### 6 Ensure Launcher Compatibility

Update:

```
project_status.json
game.config.json
```

so the lumina launcher detects the game.

---

# Example Command

User may say:

```
Generate 3 new LUMINA games
```

Claude should:

1. scan existing projects
2. choose unused genres
3. generate new project folders
4. implement playable prototypes