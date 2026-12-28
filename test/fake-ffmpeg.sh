#!/bin/sh
# Stands in for FFmpeg: one header (ftyp, moov) and one fragment (moof, mdat), then it keeps running.
printf '\000\000\000\010ftyp\000\000\000\010moov\000\000\000\010moof\000\000\000\010mdat'
exec sleep 60
