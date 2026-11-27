{
	"patcher": {
		"fileversion": 1,
		"appversion": {
			"major": 8,
			"minor": 6,
			"revision": 0,
			"architecture": "x64",
			"modernui": 1
		},
		"classnamespace": "box",
		"rect": [
			100.0,
			100.0,
			1100.0,
			600.0
		],
		"openrect": [
			0.0,
			0.0,
			0.0,
			169.0
		],
		"bglocked": 0,
		"openinpresentation": 1,
		"default_fontsize": 10.0,
		"default_fontface": 0,
		"default_fontname": "Arial Bold",
		"gridonopen": 1,
		"gridsize": [
			8.0,
			8.0
		],
		"gridsnaponopen": 1,
		"objectsnaponopen": 1,
		"statusbarvisible": 2,
		"toolbarvisible": 1,
		"boxanimatetime": 500,
		"enablehscroll": 1,
		"enablevscroll": 1,
		"devicewidth": 290.0,
		"description": "Links Live's tempo, beat and levels to the browser video mixer over a WebSocket: on this computer, or with Network on and a pairing code, from another computer of the local network. Sends transients and pitch to mixer pages that ask.",
		"digest": "",
		"tags": "",
		"style": "",
		"subpatcher_template": "",
		"boxes": [
			{
				"box": {
					"id": "in",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"patching_rect": [
						20.0,
						20.0,
						53.0,
						20.0
					],
					"outlettype": [
						"signal",
						"signal"
					],
					"text": "plugin~"
				}
			},
			{
				"box": {
					"id": "out",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"patching_rect": [
						20.0,
						420.0,
						53.0,
						20.0
					],
					"outlettype": [
						"signal",
						"signal"
					],
					"text": "plugout~"
				}
			},
			{
				"box": {
					"id": "sum",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						120.0,
						50.0,
						30.0,
						20.0
					],
					"outlettype": [
						"signal"
					],
					"text": "+~"
				}
			},
			{
				"box": {
					"id": "half",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						120.0,
						80.0,
						42.0,
						20.0
					],
					"outlettype": [
						"signal"
					],
					"text": "*~ 0.5"
				}
			},
			{
				"box": {
					"id": "x1",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"patching_rect": [
						120.0,
						110.0,
						66.0,
						20.0
					],
					"outlettype": [
						"signal",
						"signal"
					],
					"text": "cross~ 150"
				}
			},
			{
				"box": {
					"id": "x2",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 2,
					"patching_rect": [
						220.0,
						140.0,
						72.0,
						20.0
					],
					"outlettype": [
						"signal",
						"signal"
					],
					"text": "cross~ 2000"
				}
			},
			{
				"box": {
					"id": "pk_bass",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						120.0,
						200.0,
						74.0,
						20.0
					],
					"outlettype": [
						"float"
					],
					"text": "peakamp~ 16"
				}
			},
			{
				"box": {
					"id": "pl_bass",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						120.0,
						230.0,
						104.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend level bass"
				}
			},
			{
				"box": {
					"id": "mt_bass",
					"maxclass": "live.meter~",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						460.0,
						200.0,
						10.0,
						80.0
					],
					"outlettype": [
						"float",
						"int"
					],
					"presentation": 1,
					"presentation_rect": [
						214.0,
						28.0,
						10.0,
						112.0
					]
				}
			},
			{
				"box": {
					"id": "ml_bass",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						458.0,
						284.0,
						16.0,
						18.0
					],
					"text": "B",
					"presentation": 1,
					"presentation_rect": [
						211.0,
						144.0,
						16.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "pk_mid",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						230.0,
						200.0,
						74.0,
						20.0
					],
					"outlettype": [
						"float"
					],
					"text": "peakamp~ 16"
				}
			},
			{
				"box": {
					"id": "pl_mid",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						230.0,
						230.0,
						104.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend level mid"
				}
			},
			{
				"box": {
					"id": "mt_mid",
					"maxclass": "live.meter~",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						480.0,
						200.0,
						10.0,
						80.0
					],
					"outlettype": [
						"float",
						"int"
					],
					"presentation": 1,
					"presentation_rect": [
						236.0,
						28.0,
						10.0,
						112.0
					]
				}
			},
			{
				"box": {
					"id": "ml_mid",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						478.0,
						284.0,
						16.0,
						18.0
					],
					"text": "M",
					"presentation": 1,
					"presentation_rect": [
						233.0,
						144.0,
						16.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "pk_high",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						340.0,
						200.0,
						74.0,
						20.0
					],
					"outlettype": [
						"float"
					],
					"text": "peakamp~ 16"
				}
			},
			{
				"box": {
					"id": "pl_high",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						340.0,
						230.0,
						104.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend level high"
				}
			},
			{
				"box": {
					"id": "mt_high",
					"maxclass": "live.meter~",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						500.0,
						200.0,
						10.0,
						80.0
					],
					"outlettype": [
						"float",
						"int"
					],
					"presentation": 1,
					"presentation_rect": [
						258.0,
						28.0,
						10.0,
						112.0
					]
				}
			},
			{
				"box": {
					"id": "ml_high",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						498.0,
						284.0,
						16.0,
						18.0
					],
					"text": "H",
					"presentation": 1,
					"presentation_rect": [
						255.0,
						144.0,
						16.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "fz",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"patching_rect": [
						20.0,
						140.0,
						46.0,
						20.0
					],
					"outlettype": [
						"float",
						"float",
						"bang"
					],
					"text": "fzero~"
				}
			},
			{
				"box": {
					"id": "pfz",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						20.0,
						230.0,
						78.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend pitch"
				}
			},
			{
				"box": {
					"id": "node",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						120.0,
						300.0,
						250.0,
						20.0
					],
					"outlettype": [
						"",
						""
					],
					"text": "node.script video-mixer-link.js @autostart 1"
				}
			},
			{
				"box": {
					"id": "route",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 6,
					"patching_rect": [
						120.0,
						330.0,
						170.0,
						20.0
					],
					"outlettype": [
						"",
						"",
						"",
						"",
						"",
						""
					],
					"text": "route lom status ready info code"
				}
			},
			{
				"box": {
					"id": "setst",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						240.0,
						360.0,
						70.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend set"
				}
			},
			{
				"box": {
					"id": "status",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						240.0,
						390.0,
						190.0,
						31.0
					],
					"text": "starting…",
					"presentation": 1,
					"presentation_rect": [
						8.0,
						22.0,
						196.0,
						31.0
					],
					"presentation_linecount": 2,
					"linecount": 2
				}
			},
			{
				"box": {
					"id": "port",
					"maxclass": "live.numbox",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						520.0,
						330.0,
						56.0,
						15.0
					],
					"outlettype": [
						"",
						"float"
					],
					"presentation": 1,
					"presentation_rect": [
						36.0,
						58.0,
						52.0,
						15.0
					],
					"parameter_enable": 1,
					"varname": "Port",
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_type": 0,
							"parameter_unitstyle": 0,
							"parameter_mmin": 1024.0,
							"parameter_mmax": 65535.0,
							"parameter_initial_enable": 1,
							"parameter_initial": [
								49731.0
							],
							"parameter_longname": "Port",
							"parameter_shortname": "Port",
							"parameter_invisible": 1,
							"parameter_info": "The port the mixer page connects to. Set the same port in the mixer's Setup."
						}
					}
				}
			},
			{
				"box": {
					"id": "portl",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						490.0,
						330.0,
						30.0,
						18.0
					],
					"text": "Port",
					"presentation": 1,
					"presentation_rect": [
						6.0,
						56.0,
						30.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "iport",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						360.0,
						50.0,
						20.0
					],
					"outlettype": [
						"int"
					],
					"text": "i 49731"
				}
			},
			{
				"box": {
					"id": "pport",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						390.0,
						76.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend port"
				}
			},
			{
				"box": {
					"id": "lev",
					"maxclass": "live.toggle",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						330.0,
						15.0,
						15.0
					],
					"outlettype": [
						""
					],
					"presentation": 1,
					"presentation_rect": [
						100.0,
						58.0,
						15.0,
						15.0
					],
					"parameter_enable": 1,
					"varname": "Send Levels",
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_type": 2,
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_mmax": 1.0,
							"parameter_initial_enable": 1,
							"parameter_initial": [
								1.0
							],
							"parameter_longname": "Send Levels",
							"parameter_shortname": "Levels",
							"parameter_invisible": 1,
							"parameter_info": "Send the bass, mid and high levels of this track to the mixer."
						}
					}
				}
			},
			{
				"box": {
					"id": "levl",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						640.0,
						328.0,
						70.0,
						18.0
					],
					"text": "Send levels",
					"presentation": 1,
					"presentation_rect": [
						118.0,
						56.0,
						80.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "ilev",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						360.0,
						30.0,
						20.0
					],
					"outlettype": [
						"int"
					],
					"text": "i 1"
				}
			},
			{
				"box": {
					"id": "plev",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						390.0,
						86.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend levels"
				}
			},
			{
				"box": {
					"id": "net",
					"maxclass": "live.toggle",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						720.0,
						330.0,
						15.0,
						15.0
					],
					"outlettype": [
						""
					],
					"presentation": 1,
					"presentation_rect": [
						8.0,
						78.0,
						15.0,
						15.0
					],
					"parameter_enable": 1,
					"varname": "Network",
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_type": 2,
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_mmax": 1.0,
							"parameter_initial_enable": 1,
							"parameter_initial": [
								0.0
							],
							"parameter_longname": "Network",
							"parameter_shortname": "Network",
							"parameter_invisible": 1,
							"parameter_info": "Let mixer pages on other computers of this network connect, with the pairing code shown."
						}
					}
				}
			},
			{
				"box": {
					"id": "netl",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						740.0,
						328.0,
						60.0,
						18.0
					],
					"text": "Network",
					"presentation": 1,
					"presentation_rect": [
						26.0,
						76.0,
						60.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "inet",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						720.0,
						360.0,
						30.0,
						20.0
					],
					"outlettype": [
						"int"
					],
					"text": "i 0"
				}
			},
			{
				"box": {
					"id": "pnet",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						720.0,
						390.0,
						92.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend network"
				}
			},
			{
				"box": {
					"id": "code",
					"maxclass": "live.numbox",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						520.0,
						440.0,
						60.0,
						15.0
					],
					"outlettype": [
						"",
						"float"
					],
					"parameter_enable": 1,
					"varname": "Pairing Code",
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_type": 0,
							"parameter_unitstyle": 0,
							"parameter_mmin": 0.0,
							"parameter_mmax": 999999.0,
							"parameter_initial_enable": 1,
							"parameter_initial": [
								0.0
							],
							"parameter_longname": "Pairing Code",
							"parameter_shortname": "Code",
							"parameter_invisible": 1,
							"parameter_info": "The code a mixer on another computer must send (0: none made yet)."
						}
					}
				}
			},
			{
				"box": {
					"id": "icode",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						470.0,
						50.0,
						20.0
					],
					"outlettype": [
						"int"
					],
					"text": "i 0"
				}
			},
			{
				"box": {
					"id": "pcode",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						500.0,
						76.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend code"
				}
			},
			{
				"box": {
					"id": "renew",
					"maxclass": "live.text",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						620.0,
						440.0,
						64.0,
						16.0
					],
					"outlettype": [
						"",
						""
					],
					"text": "New code",
					"presentation": 1,
					"presentation_rect": [
						100.0,
						77.0,
						64.0,
						16.0
					],
					"texton": "New code",
					"mode": 0,
					"parameter_enable": 0
				}
			},
			{
				"box": {
					"id": "trenew",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						470.0,
						24.0,
						20.0
					],
					"outlettype": [
						"bang"
					],
					"text": "t b"
				}
			},
			{
				"box": {
					"id": "mrenew",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						500.0,
						54.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "newcode"
				}
			},
			{
				"box": {
					"id": "setinfo",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						340.0,
						360.0,
						70.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend set"
				}
			},
			{
				"box": {
					"id": "info",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						340.0,
						390.0,
						200.0,
						56.0
					],
					"text": "Network off: pages on this computer only.",
					"presentation": 1,
					"presentation_rect": [
						8.0,
						96.0,
						200.0,
						54.0
					],
					"presentation_linecount": 4,
					"linecount": 4
				}
			},
			{
				"box": {
					"id": "ons",
					"maxclass": "live.toggle",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						540.0,
						15.0,
						15.0
					],
					"outlettype": [
						""
					],
					"presentation": 1,
					"presentation_rect": [
						8.0,
						153.0,
						15.0,
						15.0
					],
					"parameter_enable": 1,
					"varname": "Onsets",
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_type": 2,
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_mmax": 1.0,
							"parameter_initial_enable": 1,
							"parameter_initial": [
								1.0
							],
							"parameter_longname": "Onsets",
							"parameter_shortname": "Onsets",
							"parameter_invisible": 1,
							"parameter_info": "Send transients (onsets in the full, low, mid and high bands) to mixer pages that ask."
						}
					}
				}
			},
			{
				"box": {
					"id": "onsl",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						540.0,
						538.0,
						50.0,
						18.0
					],
					"text": "Onsets",
					"presentation": 1,
					"presentation_rect": [
						26.0,
						151.0,
						56.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "ions",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						570.0,
						30.0,
						20.0
					],
					"outlettype": [
						"int"
					],
					"text": "i 1"
				}
			},
			{
				"box": {
					"id": "pons",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						520.0,
						600.0,
						92.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend onsetsw"
				}
			},
			{
				"box": {
					"id": "pit",
					"maxclass": "live.toggle",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						540.0,
						15.0,
						15.0
					],
					"outlettype": [
						""
					],
					"presentation": 1,
					"presentation_rect": [
						90.0,
						153.0,
						15.0,
						15.0
					],
					"parameter_enable": 1,
					"varname": "Pitch",
					"saved_attribute_attributes": {
						"valueof": {
							"parameter_type": 2,
							"parameter_enum": [
								"off",
								"on"
							],
							"parameter_mmax": 1.0,
							"parameter_initial_enable": 1,
							"parameter_initial": [
								1.0
							],
							"parameter_longname": "Pitch",
							"parameter_shortname": "Pitch",
							"parameter_invisible": 1,
							"parameter_info": "Send the track's pitch (fzero~) to mixer pages that ask."
						}
					}
				}
			},
			{
				"box": {
					"id": "pitl",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						640.0,
						538.0,
						50.0,
						18.0
					],
					"text": "Pitch",
					"presentation": 1,
					"presentation_rect": [
						108.0,
						151.0,
						56.0,
						18.0
					]
				}
			},
			{
				"box": {
					"id": "ipit",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						570.0,
						30.0,
						20.0
					],
					"outlettype": [
						"int"
					],
					"text": "i 1"
				}
			},
			{
				"box": {
					"id": "ppit",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						620.0,
						600.0,
						92.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend pitchsw"
				}
			},
			{
				"box": {
					"id": "tready",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 6,
					"patching_rect": [
						120.0,
						360.0,
						80.0,
						20.0
					],
					"outlettype": [
						"bang",
						"bang",
						"bang",
						"bang",
						"bang",
						"bang"
					],
					"text": "t b b b b b b"
				}
			},
			{
				"box": {
					"id": "dev",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"patching_rect": [
						800.0,
						20.0,
						85.0,
						20.0
					],
					"outlettype": [
						"bang",
						"int",
						"int"
					],
					"text": "live.thisdevice"
				}
			},
			{
				"box": {
					"id": "tdev",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 2,
					"patching_rect": [
						800.0,
						50.0,
						40.0,
						20.0
					],
					"outlettype": [
						"int",
						"bang"
					],
					"text": "t 1 b"
				}
			},
			{
				"box": {
					"id": "path",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						860.0,
						80.0,
						80.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "path live_set"
				}
			},
			{
				"box": {
					"id": "lpath",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 3,
					"patching_rect": [
						860.0,
						110.0,
						60.0,
						20.0
					],
					"outlettype": [
						"",
						"",
						""
					],
					"text": "live.path"
				}
			},
			{
				"box": {
					"id": "lobj",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						800.0,
						260.0,
						70.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "live.object"
				}
			},
			{
				"box": {
					"id": "m16",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						800.0,
						140.0,
						54.0,
						20.0
					],
					"outlettype": [
						"bang"
					],
					"text": "metro 16"
				}
			},
			{
				"box": {
					"id": "m100",
					"maxclass": "newobj",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						960.0,
						140.0,
						60.0,
						20.0
					],
					"outlettype": [
						"bang"
					],
					"text": "metro 100"
				}
			},
			{
				"box": {
					"id": "gsong",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						800.0,
						170.0,
						124.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "get current_song_time"
				}
			},
			{
				"box": {
					"id": "t4",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 4,
					"patching_rect": [
						960.0,
						170.0,
						60.0,
						20.0
					],
					"outlettype": [
						"bang",
						"bang",
						"bang",
						"bang"
					],
					"text": "t b b b b"
				}
			},
			{
				"box": {
					"id": "g_tempo",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						960.0,
						210.0,
						124.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "get tempo"
				}
			},
			{
				"box": {
					"id": "g_is_playing",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						1090.0,
						210.0,
						124.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "get is_playing"
				}
			},
			{
				"box": {
					"id": "g_signature_numerator",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						1220.0,
						210.0,
						124.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "get signature_numerator"
				}
			},
			{
				"box": {
					"id": "g_signature_denominator",
					"maxclass": "message",
					"numinlets": 2,
					"numoutlets": 1,
					"patching_rect": [
						1350.0,
						210.0,
						124.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "get signature_denominator"
				}
			},
			{
				"box": {
					"id": "plom",
					"maxclass": "newobj",
					"numinlets": 1,
					"numoutlets": 1,
					"patching_rect": [
						800.0,
						290.0,
						70.0,
						20.0
					],
					"outlettype": [
						""
					],
					"text": "prepend lom"
				}
			},
			{
				"box": {
					"id": "title",
					"maxclass": "comment",
					"numinlets": 1,
					"numoutlets": 0,
					"patching_rect": [
						20.0,
						460.0,
						120.0,
						20.0
					],
					"text": "Video mixer link",
					"presentation": 1,
					"presentation_rect": [
						6.0,
						2.0,
						160.0,
						20.0
					],
					"fontsize": 12.0
				}
			}
		],
		"lines": [
			{
				"patchline": {
					"source": [
						"in",
						0
					],
					"destination": [
						"out",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"in",
						1
					],
					"destination": [
						"out",
						1
					]
				}
			},
			{
				"patchline": {
					"source": [
						"in",
						0
					],
					"destination": [
						"sum",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"in",
						1
					],
					"destination": [
						"sum",
						1
					]
				}
			},
			{
				"patchline": {
					"source": [
						"sum",
						0
					],
					"destination": [
						"half",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"half",
						0
					],
					"destination": [
						"x1",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x1",
						1
					],
					"destination": [
						"x2",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x1",
						0
					],
					"destination": [
						"pk_bass",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pk_bass",
						0
					],
					"destination": [
						"pl_bass",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x1",
						0
					],
					"destination": [
						"mt_bass",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x2",
						0
					],
					"destination": [
						"pk_mid",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pk_mid",
						0
					],
					"destination": [
						"pl_mid",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x2",
						0
					],
					"destination": [
						"mt_mid",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x2",
						1
					],
					"destination": [
						"pk_high",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pk_high",
						0
					],
					"destination": [
						"pl_high",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"x2",
						1
					],
					"destination": [
						"mt_high",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"half",
						0
					],
					"destination": [
						"fz",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"fz",
						0
					],
					"destination": [
						"pfz",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pfz",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pl_bass",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pl_mid",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pl_high",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"node",
						0
					],
					"destination": [
						"route",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"route",
						1
					],
					"destination": [
						"setst",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"setst",
						0
					],
					"destination": [
						"status",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"port",
						0
					],
					"destination": [
						"iport",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"iport",
						0
					],
					"destination": [
						"pport",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pport",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"lev",
						0
					],
					"destination": [
						"ilev",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"ilev",
						0
					],
					"destination": [
						"plev",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"plev",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"net",
						0
					],
					"destination": [
						"inet",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"inet",
						0
					],
					"destination": [
						"pnet",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pnet",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"route",
						4
					],
					"destination": [
						"code",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"code",
						0
					],
					"destination": [
						"icode",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"icode",
						0
					],
					"destination": [
						"pcode",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pcode",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"renew",
						0
					],
					"destination": [
						"trenew",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"trenew",
						0
					],
					"destination": [
						"mrenew",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"mrenew",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"route",
						3
					],
					"destination": [
						"setinfo",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"setinfo",
						0
					],
					"destination": [
						"info",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"ons",
						0
					],
					"destination": [
						"ions",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"ions",
						0
					],
					"destination": [
						"pons",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pons",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"pit",
						0
					],
					"destination": [
						"ipit",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"ipit",
						0
					],
					"destination": [
						"ppit",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"ppit",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"route",
						2
					],
					"destination": [
						"tready",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tready",
						0
					],
					"destination": [
						"iport",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tready",
						1
					],
					"destination": [
						"inet",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tready",
						2
					],
					"destination": [
						"ilev",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tready",
						3
					],
					"destination": [
						"icode",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tready",
						4
					],
					"destination": [
						"ions",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tready",
						5
					],
					"destination": [
						"ipit",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"dev",
						0
					],
					"destination": [
						"tdev",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tdev",
						1
					],
					"destination": [
						"path",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"path",
						0
					],
					"destination": [
						"lpath",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"lpath",
						1
					],
					"destination": [
						"lobj",
						1
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tdev",
						0
					],
					"destination": [
						"m16",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"tdev",
						0
					],
					"destination": [
						"m100",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"m16",
						0
					],
					"destination": [
						"gsong",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"gsong",
						0
					],
					"destination": [
						"lobj",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"m100",
						0
					],
					"destination": [
						"t4",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"t4",
						0
					],
					"destination": [
						"g_tempo",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"g_tempo",
						0
					],
					"destination": [
						"lobj",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"t4",
						1
					],
					"destination": [
						"g_is_playing",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"g_is_playing",
						0
					],
					"destination": [
						"lobj",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"t4",
						2
					],
					"destination": [
						"g_signature_numerator",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"g_signature_numerator",
						0
					],
					"destination": [
						"lobj",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"t4",
						3
					],
					"destination": [
						"g_signature_denominator",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"g_signature_denominator",
						0
					],
					"destination": [
						"lobj",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"route",
						0
					],
					"destination": [
						"lobj",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"lobj",
						0
					],
					"destination": [
						"plom",
						0
					]
				}
			},
			{
				"patchline": {
					"source": [
						"plom",
						0
					],
					"destination": [
						"node",
						0
					]
				}
			}
		],
		"dependency_cache": [],
		"latency": 0,
		"autosave": 0
	}
}
