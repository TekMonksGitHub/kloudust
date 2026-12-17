#!/bin/bash

# Params
# {1} Local cached image name; will be cached to /kloudust/shared/catalog/{2}

CACHED_NAME="{1}"

function exitFailed() {
    echo Failed
    exit 1
}

printf "Deleting image from the catalog\n"
if ! sudo rm "/kloudust/shared/catalog/$CACHED_NAME"; then exitFailed; fi

printf "\n\nImage deleted successfully\n"
exit 0