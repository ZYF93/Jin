cmake_minimum_required(VERSION 3.20)
project(jin-sandbox-helper CXX)
set(CMAKE_CXX_STANDARD 17)
add_executable(jin-sandbox-helper main.cpp)
target_compile_definitions(jin-sandbox-helper PRIVATE UNICODE _UNICODE)
# Static CRT so the helper runs without a VC++ redistributable install.
set_property(TARGET jin-sandbox-helper PROPERTY MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")
