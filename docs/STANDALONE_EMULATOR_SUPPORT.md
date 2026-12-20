# Peanuts Native (Nintendo Switch)

Platform folders in `STANDALONE_EMU_SYNC_FOLDER` are matched through the `switch` entry in `platform_mapping.yaml`. Each game's title ID is matched to a Switch ROM in RomM by the `[title ID]` tag in the ROM's file name, otherwise by game name from a bundled title list sourced from Peanuts Native, preferring the base game over updates and DLC.

## How to set up Peanuts Native
The easiest way to do this is to go to the global app settings ("X" by default) and hit "Add Folder" -> "Saves" and specify a folder of your choice. Peanuts Native will then ask you to approve provisioning the folder and will copy over all the save data from games that don't have a game-specific saves folder automatically. RomM-Syncthing-Sync only supports Peanuts Native's standard sorting scheme. Outside of that, reliable save uploads and tracking are not guaranteed.